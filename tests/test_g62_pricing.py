from decimal import Decimal
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugin/scripts'))
import cost_meter as meter
import live_usage as live
import usage_dispatch


class GPT62PricingTests(unittest.TestCase):
    def segment(self, model, inputs=272000, timestamp='2026-11-17T20:00:00Z'):
        return {'model': model, 'provider': 'openai', 'request_known': True, 'cache_write_known': True,
                'timestamp': timestamp,
                'usage': dict(zip(meter.FIELDS, [inputs, 100000, 72000, 100000, 20000, inputs+100000]))}

    def test_published_rates_all_available_tiers_and_per_request_context(self):
        for model, scale in [('gpt-6.2-sol', Decimal(1)), ('gpt-6.2-astra', Decimal(4))]:
            for tier, factor in [('standard', Decimal(1)), ('fast', Decimal(2)),
                                 ('batch', Decimal('.5')), ('ultrafast', Decimal(3))]:
                with self.subTest(model=model, tier=tier):
                    prices = meter.Prices(tier=tier)
                    self.assertEqual(prices.cost(self.segment(model)), (Decimal('1.390') * scale * factor, None))
                    self.assertEqual(prices.cost(self.segment(model, 272001)), (Decimal('2.280004') * scale * factor, None))
            amount, reason = meter.Prices(tier='flex').cost(self.segment(model))
            self.assertIsNone(amount)
            self.assertIn('unavailable', reason)

    def test_ultrafast_promotion_uses_request_time_at_pacific_boundary(self):
        for model, scale in [('gpt-6.2-sol', Decimal(1)), ('gpt-6.2-astra', Decimal(4))]:
            prices = meter.Prices(tier='ultrafast')
            for timestamp, factor in [('2027-02-28T23:59:59.999-08:00', 3),
                                      ('2027-03-01T00:00:00-08:00', 6),
                                      (meter.timestamp_ms('2027-03-01T08:00:00Z'), 6)]:
                with self.subTest(model=model, timestamp=timestamp):
                    self.assertEqual(prices.cost(self.segment(model, timestamp=timestamp)),
                                     (Decimal('1.390') * scale * factor, None))
            for timestamp in [None, True, float('nan'), '2027-03-01T00:00:00']:
                amount, reason = prices.cost(self.segment(model, timestamp=timestamp))
                self.assertIsNone(amount)
                self.assertIn('timestamp', reason)

    def test_unknown_names_and_missing_counts_remain_unpriced(self):
        for model in ['gpt-6.2', 'gpt-6.2-sol-unknown', 'gpt-6.2-astra-preview']:
            amount, reason = meter.Prices().cost(self.segment(model))
            self.assertIsNone(amount)
            self.assertIn('Unknown model', reason)
        seg = self.segment('gpt-6.2-sol')
        seg['cache_write_known'] = False
        self.assertIn('Cache-write', meter.Prices().cost(seg)[1])

    def test_existing_account_and_conversation_ledgers_reprice_without_new_records(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            folder = home / 'sessions/2026/11/17'
            folder.mkdir(parents=True)
            data = home / 'private'
            expected = {}
            for model, scale in [('gpt-6.2-sol', Decimal(1)), ('gpt-6.2-astra', Decimal(4))]:
                sid = model
                values = self.segment(model)['usage']
                timestamp = '2026-11-17T20:00:00Z'
                rows = [
                    {'type': 'session_meta', 'payload': {'id': sid, 'model_provider': 'openai'}},
                    {'type': 'turn_context', 'payload': {'turn_id': 'turn', 'model': model}},
                    {'type': 'token_usage_record', 'timestamp': timestamp,
                     'payload': {'thread_id': sid, 'turn_id': 'turn', 'response_id': 'request',
                                 'service_tier': 'ultrafast', 'usage': values,
                                 'turn_token_usage': values, 'thread_token_usage': values}}]
                (folder / ('rollout-test-'+sid+'.jsonl')).write_text(''.join(json.dumps(r)+'\n' for r in rows))
                expected[sid] = Decimal('4.170') * scale
            before_bytes = {p: p.read_bytes() for p in folder.iterdir()}
            with patch.dict(os.environ, {'CODEX_HOME': str(home), 'TOKENLENS_DATA': str(data)}):
                old = meter.Prices(tier='observed')
                del old.data['models']['gpt-6.2-sol']
                del old.data['models']['gpt-6.2-astra']
                with patch.object(live.meter, 'Prices', return_value=old):
                    for sid in expected:
                        self.assertIsNone(usage_dispatch.dispatch({'operation': 'thread', 'thread_id': sid})['total']['amount'])
                    self.assertIsNone(usage_dispatch.dispatch({'operation': 'account'})['total']['amount'])
                for _ in range(2):
                    for sid, amount in expected.items():
                        report = usage_dispatch.dispatch({'operation': 'thread', 'thread_id': sid})
                        self.assertTrue(report['total']['costComplete'])
                        self.assertEqual(Decimal(str(report['total']['amount'])), amount)
                        self.assertEqual(report['total']['totalTokens'], 372000)
                    account = usage_dispatch.dispatch({'operation': 'account'})
                    self.assertTrue(account['total']['costComplete'])
                    self.assertEqual(Decimal(account['total']['amount']), sum(expected.values()))
            self.assertEqual(before_bytes, {p: p.read_bytes() for p in folder.iterdir()})
