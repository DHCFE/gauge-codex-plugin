"""Read turn timing and visible output counts from local Codex telemetry."""
from contextlib import closing
import hashlib
import sqlite3


def number(value):
    return value if type(value) is int and 0 <= value <= 253402300799999 else None


def first_output(home, sid, tid, start, end):
    # Debug item creation is an observable output boundary, not the provider's
    # first token. Scope it to the first sampling request of the active turn.
    candidates = sorted((p for p in home.glob('logs_*.sqlite') if p.stem[5:].isdigit()),
                        key=lambda p: int(p.stem[5:]), reverse=True)
    first = None
    for path in candidates[:3]:
        try:
            with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=0.1)) as db:
                row = db.execute('''SELECT ts, ts_nanos FROM logs
                    WHERE thread_id=? AND ts BETWEEN ? AND ? AND target='codex_core::stream_events_utils'
                    AND level='DEBUG' AND instr(feedback_log_body, ?) > 0
                    AND instr(feedback_log_body, '}: Output item item_type=') > 0
                    AND (ts > ? OR ts_nanos >= ?) AND (ts < ? OR ts_nanos < ?)
                    ORDER BY ts, ts_nanos LIMIT 1''', (sid, start // 1000, end // 1000,
                    'try_run_sampling_request{turn_id='+tid+' ', start // 1000, start % 1000 * 1_000_000,
                    end // 1000, end % 1000 * 1_000_000)).fetchone()
            if row and number(row[0]) is not None and number(row[1]) is not None:
                value = row[0] * 1000 + row[1] // 1_000_000 - start
                first = value if first is None else min(value, first)
        except (OSError, sqlite3.Error):
            continue
    return first


def throughput(items):
    if not items:
        return None
    elapsed = tokens = end = 0
    for start, stop, count in sorted(items):
        elapsed += max(0, stop - max(end, start))
        end = max(end, stop)
        tokens += count
    return round(tokens * 1000 / elapsed, 2) if elapsed else None


def capture(state, row, stamp):
    """Cache counts and timestamps during the ledger scan, including multi-frame archives."""
    p = row['payload']
    tid, sid = p.get('turn_id'), state['meta']['id']
    if not isinstance(tid, str) or not tid or len(tid) > 512 or p.get('thread_id', sid) != sid:
        return
    timing = state.setdefault('timings', {})
    if p.get('type') == 'task_started':
        started = stamp(row.get('timestamp'))
        if started is not None:
            timing.setdefault('starts', {}).setdefault(tid, started)
    elif p.get('type') == 'task_complete':
        value, duration = number(p.get('time_to_first_token_ms')), number(p.get('duration_ms'))
        if value is not None and (duration is None or value <= duration):
            timing.setdefault('native', {})[tid] = value
    elif p.get('type') == 'item_completed' and p.get('thread_id') == sid:
        item = p.get('item')
        if not isinstance(item, dict) or item.get('type') != 'AgentMessage':
            return
        item_id = item.get('id')
        start, end, count = (number(p.get(key)) for key in ('started_at_ms', 'completed_at_ms', 'content_token_count'))
        if not isinstance(item_id, str) or not item_id or start is None or end is None or end <= start or not count:
            return
        key = hashlib.sha256(item_id.encode()).hexdigest()
        items = timing.setdefault('segments', {}).setdefault(tid, {})
        sample = [start, end, count]
        if items.setdefault(key, sample) != sample:
            items[key] = None  # Conflicting duplicates cannot establish throughput.


def read(home, sid, observed, now):
    timing = observed.get('timings', {})
    starts, native = timing.get('starts', {}), timing.get('native', {})
    segments = timing.get('segments', {})
    truncated = observed.get('timingPartial', False)
    turns = set(observed['turns'])
    current = observed['current']
    estimate = None
    if current in starts and current not in native and observed['statuses'].get(current) == 'running':
        start = starts[current]
        own = [r for r in observed['records'] if r['threadId'] == sid and r['turnId'] == current]
        # After the first request settles, an absent or ambiguous boundary
        # cannot justify reporting a later request's item as the first one.
        ends = [r.get('timestamp') for r in own]
        if not ends or (all(r['source'] == 'native-request' and r['timestamp'] is not None for r in own)
                        and min(ends) > start):
            stop = min([now + 1, *ends])
            if stop > start:
                estimate = first_output(home, sid, current, start, stop)
    result = {}
    for tid in turns:
        samples = [sample for sample in segments.get(tid, {}).values() if sample is not None]
        ttft = native.get(tid, estimate if tid == current else None)
        if samples or ttft is not None or tid == current:
            result[tid] = {'tokensPerSecond': throughput(samples), 'textSegments': len(samples),
                           'textPartial': truncated and tid == current,
                           'firstTokenMs': ttft,
                           'firstTokenSource': 'codex' if tid in native else 'output-item' if ttft is not None else None}
    return result
