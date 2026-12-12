"""Bundled local telemetry entrypoint. Accept counts-only JSON, never chat text."""
import json
import os
import sys
import live_usage
import account_usage


def stream_export(query, output):
    """One read snapshot, one UTF-8 stream. Never create an unprotected temp file."""
    request = dict(query, _summaryOnly=True, recordLimit=0, tier='observed')
    usage = account_usage.snapshot(request)
    export = usage['export']
    print(json.dumps({'status':usage['coverage']['status'], 'format':export['format'],
                      'mimeType':export['mediaType'], 'recordCount':usage['recordCount']}),
          file=output, flush=True)
    if export['format'] == 'json':
        # Encode each row with the accelerated JSON encoder. This avoids both
        # constructing a second copy of the whole ledger and writing one token
        # at a time through Python's recursive json.dump iterator.
        encode = json.JSONEncoder(ensure_ascii=False, separators=(',', ':')).encode
        output.write('{')
        for index, (name, value) in enumerate(export['data'].items()):
            if index:
                output.write(',')
            output.write(encode(name) + ':')
            if isinstance(value, list):
                output.write('[')
                for i, row in enumerate(value):
                    if i:
                        output.write(',')
                    output.write(encode(row))
                output.write(']')
            else:
                output.write(encode(value))
        output.write('}')
    else:
        output.write(export['data'])


def dispatch(request):
    operation = request.get('operation', 'thread')
    if operation == 'thread':
        return live_usage.snapshot(request.get('thread_id'), tier='observed')
    if operation == 'cloud':
        import cloud_usage
        return cloud_usage.dispatch(request.get('request', {}))
    if operation == 'index':
        return account_usage.read_ledger({}, *account_usage.locations(), index_only=True)
    if operation == 'periods':
        return account_usage.period_summaries(request.get('request', {}).get('periods'))
    if operation == 'account':
        query = dict(request.get('request', {}))
        query.setdefault('pricesFile', str(live_usage.ROOT / 'data/prices.json'))
        query.setdefault('tier', 'observed')
        return account_usage.snapshot(query)
    raise ValueError('Unsupported telemetry operation')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        request = json.loads(sys.stdin.read() or '{}')
        if request.get('operation') == 'stream_export':
            stream_export(request.get('request', {}), sys.stdout)
        else:
            print(json.dumps(dispatch(request), ensure_ascii=False))
    except Exception as exc:
        # Never forward arbitrary process/auth diagnostics into the model or panel.
        print(json.dumps({'error': str(exc) if isinstance(exc, ValueError) else type(exc).__name__}, ensure_ascii=False))
        sys.exit(1)
