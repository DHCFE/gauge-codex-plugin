"""Counts-only ledger for Codex Cloud thread/tokenUsage/updated notifications.

Each event has a per-request 'last' and a thread-wide 'total'. A gap in the
latter is not a request. It may span any number of models, contexts and turns.
Never apply the current price, model or turn id to that gap.
"""
from collections import defaultdict
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3

import cost_meter as meter
import live_usage
import service_tiers

UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', re.I)
FIELDS = ('inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens',
          'outputTokens', 'reasoningOutputTokens', 'totalTokens')
MAX_SAFE = 2**53 - 1


def ident(value):
    if not isinstance(value, str) or not UUID.fullmatch(value):
        raise ValueError('Invalid Cloud identifier.')
    return value.lower()


def counters(raw):
    if not isinstance(raw, dict):
        raise ValueError('Missing Cloud usage.')
    usage = meter.usage({key: raw[wire] for key, wire in zip(meter.FIELDS, FIELDS) if wire in raw})
    if usage['total_tokens'] > MAX_SAFE:
        raise ValueError('Unsafe Cloud usage.')
    return usage


def record(db, event):
    thread = ident(event.get('threadId'))
    turn = ident(event.get('turnId'))
    last, total = counters(event.get('last')), counters(event.get('total'))
    position = total['total_tokens']
    if not last['total_tokens'] or any(last[k] > total[k] for k in meter.FIELDS):
        return False
    at = event.get('at')
    if type(at) is not int or meter.timestamp_ms(at) is None:
        raise ValueError('Missing Cloud observation time.')
    model = meter.label(event.get('model'))
    tier = service_tiers.request_tier({'service_tier': event.get('tier')})
    data = json.dumps([last, total], separators=(',', ':'))
    high = db.execute('SELECT position,data,turn,observed FROM samples WHERE thread=? ORDER BY position DESC LIMIT 1',
                      (thread,)).fetchone()
    previous = json.loads(high[1])[1] if high else meter.zero()
    # Some new hosted turns start a new cumulative counter. Preserve prior
    # rows and raw counters. The SQLite sort key spans counter resets.
    base = high[0] - previous['total_tokens'] if high else 0
    started = event.get('turnStartedAt')
    if base and high[2] != turn:
        old = db.execute('SELECT position FROM samples WHERE thread=? AND turn=? ORDER BY position DESC LIMIT 1',
                         (thread, turn)).fetchone()
        if old and old[0] <= base:
            return False
    if (high and turn != high[2] and type(started) is int and high[3] < started <= at + 5000
            and position <= previous['total_tokens']
            and not db.execute('SELECT 1 FROM samples WHERE thread=? AND turn=? LIMIT 1', (thread, turn)).fetchone()):
        # A replay under a different turn id is not evidence of a reset.
        if db.execute('SELECT 1 FROM samples WHERE thread=? AND position=? AND data=?',
                      (thread, base + position, data)).fetchone():
            return False
        base = high[0]
        previous = meter.zero()
    position += base
    if position > MAX_SAFE:
        return False
    existing = db.execute('SELECT data FROM samples WHERE thread=? AND position=?',
                          (thread, position)).fetchone()
    if existing:
        if existing[0] != data:
            db.execute('UPDATE samples SET conflict=1 WHERE thread=? AND position=?',
                       (thread, position))
        return False
    try:
        # Even if the total increased, a repeated "last" larger than the
        # increase would overlap an already captured request. Quarantine it.
        meter.subtract(meter.subtract(total, previous), last)
    except meter.MeterError:
        if high:
            db.execute('UPDATE samples SET discontinuity=1 WHERE thread=? AND position=?', (thread, high[0]))
        return False
    db.execute('''INSERT INTO samples
        (thread,position,turn,observed,model,tier,write_known,data)
        VALUES (?,?,?,?,?,?,?,?)''',
        (thread, position, turn, at, model, tier, 'cacheWriteInputTokens' in event['last'], data))
    return True


def rollup(rows, prices, include_turns=True):
    items = defaultdict(list)
    gaps = set()
    previous = meter.zero()
    latest_at = 0
    all_segments = []
    base = resets = 0
    for turn, observed, model, tier, write_known, data, conflict, discontinuity, position in rows:
        last, total = json.loads(data)
        if position - total['total_tokens'] != base:
            base = position - total['total_tokens']
            previous = meter.zero()
            resets += 1
            gaps.add(turn)
        latest_at = max(latest_at, observed)
        if meter.add(previous, last) != total or discontinuity or conflict:
            gaps.add(turn)
        previous = total
        if conflict:
            continue
        segment = {'usage': last, 'model': model, 'provider': 'openai',
                   'request_known': True, 'cache_write_known': bool(write_known),
                   'timestamp': observed, 'service_tier': tier or 'standard',
                   'tier_estimated': tier is None}
        items[turn].append(segment)
        all_segments.append(segment)

    def view(segments, key, incomplete):
        data = meter.turn(meter.fresh(), key)
        data['seen_usage'] = bool(segments)
        data['fallback'] = segments
        summary = meter.summarize_turn(data, prices)
        summary['source'] = 'codex-cloud-live'
        value = live_usage.view(summary, key, '')
        # The amount describes captured requests only, never the missing history.
        value['partial'] = incomplete
        value['knownUsd'] = float(summary['known_usd']) if summary['priced_tokens'] else None
        value['observedAt'] = max((s['timestamp'] for s in segments), default=None)
        value['firstObservedAt'] = min((s['timestamp'] for s in segments), default=None)
        return value

    summary = view(all_segments, 'total', bool(gaps))
    summary.update(reportedTokens=previous['total_tokens'] or None,
                   observedAt=latest_at or None,
                   capturedTurns=len(items),
                   counterResets=resets,
                   unassignedTokens=max(0, base + previous['total_tokens'] - summary['totalTokens']))
    return summary, {key: view(entries, key, key in gaps) for key, entries in items.items()} if include_turns else {}


def dispatch(query, data_dir=None, prices=None):
    ledger_key = query.get('ledgerKey')
    if not isinstance(ledger_key, str) or not re.fullmatch(r'[a-f0-9]{64}', ledger_key):
        raise ValueError('Missing Cloud identity.')
    home = Path(os.environ.get('CODEX_HOME', Path.home() / '.codex'))
    root = Path(data_dir or os.environ.get('TOKENLENS_DATA',
                home / 'plugins/data/tokenlens-local/tokenlens-prototype')) / 'cloud-usage-v1'
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    path = root / (ledger_key + '.sqlite3')
    if path.is_symlink():
        raise ValueError('Invalid Cloud store.')
    events = query.get('events', [])
    if not isinstance(events, list) or len(events) > 512:
        raise ValueError('Invalid Cloud batch.')
    selected = ident(query['threadId']) if query.get('threadId') else None
    with closing(sqlite3.connect(path, timeout=3)) as db, db:
        os.chmod(path, 0o600)
        db.execute('''CREATE TABLE IF NOT EXISTS samples(
            thread TEXT, position INTEGER, turn TEXT, observed INTEGER,
            model TEXT, tier TEXT, write_known INTEGER, data TEXT,
            conflict INTEGER DEFAULT 0, discontinuity INTEGER DEFAULT 0,
            PRIMARY KEY(thread,position)) WITHOUT ROWID''')
        if events:
            db.execute('BEGIN IMMEDIATE')
            accepted = 0
            for event in events:
                try:
                    accepted += int(record(db, event))
                except (ValueError, TypeError, AttributeError):
                    continue  # Reject a malformed update independently of its peers.
            return {'accepted': accepted}
        prices = prices or meter.Prices(live_usage.ROOT / 'data/prices.json', tier='observed')
        db.execute('BEGIN')
        threads = {}
        turns = {}
        ids = ([selected] if selected and not query.get('includeSummaries') else
               [row[0] for row in db.execute('SELECT DISTINCT thread FROM samples')])
        for tid in ids:
            rows = db.execute('''SELECT turn,observed,model,tier,write_known,data,conflict,discontinuity,position
                FROM samples WHERE thread=? ORDER BY position''', (tid,))
            summary, turn_rows = rollup(rows, prices, tid == selected)
            if summary['observedAt'] is not None:
                threads[tid] = summary
            if selected == tid:
                turns = turn_rows
        return {'threads': threads, 'turns': turns, 'threadId': selected,
                'source': 'codex-cloud-live', 'verifiedAt': prices.data['verified_at']}
