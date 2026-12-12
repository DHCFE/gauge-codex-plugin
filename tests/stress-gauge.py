"""Deterministic, synthetic pricing and reconnect stress checks. No live profile."""
from collections import defaultdict
from decimal import Decimal
from pathlib import Path
import random
import sys
import tempfile
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugin/scripts'))
import cloud_usage
import cost_meter as meter


MODEL = 'gpt-6.3-astra'
START = 1_700_000_000_000
CATEGORIES = ('input', 'cached_input', 'cache_write', 'output')
MULTIPLIER = {'standard': Decimal(1), 'fast': Decimal(2), 'batch': Decimal('.5')}


def sample(rng):
    length = rng.choice([1, 271999, 272000, 272001, 272002, 999999, rng.randrange(1500000)])
    read = rng.randint(0, length)
    write = rng.randint(0, length - read)
    output = rng.randint(0, 50000)
    counts = {'input_tokens': length, 'cached_input_tokens': read,
              'cache_write_input_tokens': write, 'output_tokens': output,
              'reasoning_output_tokens': rng.randint(0, output), 'total_tokens': length + output}
    return counts, rng.choice(['standard', 'batch', 'fast']), rng.choice(['30m', None, '12h'])


def expected(counts, tier, retention=None):
    """Reference math in tenths of one US dollar per million, independent of the rate loader."""
    length = counts['input_tokens']
    read, write = counts['cached_input_tokens'], counts['cache_write_input_tokens']
    units = (length - read - write, read, write * (2 if retention == '12h' else 1), counts['output_tokens'])
    rates = (160, 8, 200, 600) if length > 272000 else (80, 4, 100, 400)
    return [Decimal(n * r) * MULTIPLIER[tier] / 10_000_000 for n, r in zip(units, rates)]


def local(rng):
    prices = meter.Prices(tier='observed')
    requests = long_requests = 0
    for index in range(1000):
        turn = meter.turn(meter.fresh(), str(index))
        turn['seen_usage'] = True
        parts = [Decimal(0)] * 4
        long_in_turn = 0
        for _ in range(rng.randint(1, 65)):
            usage, tier, ttl = sample(rng)
            reference = expected(usage, tier, ttl)
            segment = dict(model=MODEL, provider='openai', request_known=True, cache_write_known=True,
                           cache_retention=ttl, usage=usage, timestamp=START, service_tier=tier)
            assert prices.cost(segment) == (sum(reference), None)
            requests += 1
            long_in_turn += int(usage['input_tokens'] > 272000)
            parts = [a + b for a, b in zip(parts, reference)]
            turn['fallback'].append(segment)
        long_requests += long_in_turn
        result = meter.summarize_turn(turn, prices)
        assert result['cost_complete'] and Decimal(result['usd']) == sum(parts)
        assert result['long_context_requests'] == long_in_turn
        assert sum(card['requests'] for card in result['rate_cards']) == len(turn['fallback'])
        for value, key in zip(parts, CATEGORIES):
            assert value == Decimal(result['cost_breakdown'][key]['usd'])
    print(f'PASS 1000 mixed-tier turns, {requests} requests including {long_requests} long inputs')


def cloud(rng, root):
    thread = str(uuid.UUID(int=1))

    def query(**kwargs):
        return cloud_usage.dispatch({'ledgerKey': 'c' * 64, **kwargs}, root)

    def wire(counts):
        return {k: counts[v] for k, v in zip(cloud_usage.FIELDS, meter.FIELDS)}

    def replay(batch):
        duplicates = [dict(event, at=event['at'] + 17) for event in batch]
        assert query(events=batch + duplicates)['accepted'] == len(batch)

    totals = defaultdict(Decimal)
    cumulative = meter.zero()
    missed = tokens = received = 0
    batch = []
    for i in range(12000):
        turn = str(uuid.UUID(int=900 + i // 60))
        usage, tier, _ = sample(rng)
        cumulative = meter.add(cumulative, usage)
        if i % 53 == 0:
            missed += usage['total_tokens']
            continue
        batch.append(dict(threadId=thread, turnId=turn, total=wire(cumulative), last=wire(usage),
                          model=MODEL, tier=tier, at=START + i * 36000))
        tokens += usage['total_tokens']
        received += 1
        totals[turn] += sum(expected(usage, tier))
        if len(batch) == 225:
            replay(batch)
            batch = []
    if batch:
        replay(batch)
    response = query(threadId=thread, includeSummaries=True)
    summary = response['threads'][thread]
    assert summary['requestCount'] == received
    assert summary['totalTokens'] == tokens
    assert summary['unassignedTokens'] == missed
    assert summary['reportedTokens'] == tokens + missed and summary['partial']
    assert abs(Decimal(str(summary['amount'])) - sum(totals.values())) < Decimal('.00000001')
    assert set(response['turns']) == set(totals)
    for key, price in totals.items():
        assert abs(Decimal(str(response['turns'][key]['amount'])) - price) < Decimal('.00000001')
    print(f'PASS {len(totals)} Cloud turns, {received} requests, {received} duplicates, {12000-received} gaps')


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Enable Python assertions for the verification run.')
    generator = random.Random(604182)
    local(generator)
    with tempfile.TemporaryDirectory() as folder:
        cloud(generator, Path(folder))
