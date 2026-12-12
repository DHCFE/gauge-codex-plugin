"""Published price boundaries, archived formats and live Cloud reconciliation."""
from contextlib import closing
import csv
from decimal import Decimal
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugin/scripts'))
import account_usage
import cloud_usage
import cost_meter as meter
import live_usage
from rollouts import zstd
import usage_dispatch

THREAD = '00000001-0000-4000-8000-000000000001'
TURN = '00000001-0000-4000-8000-000000000002'
NEXT = '00000001-0000-4000-8000-000000000003'
MODEL = 'gpt-6.3-astra'
COUNTS = dict(zip(meter.FIELDS, [272000, 100000, 72000, 100000, 20000, 372000]))


def transcript(counters=COUNTS):
    rows = [
        ('session_meta', {'id': THREAD, 'model_provider': 'openai'}),
        ('event_msg', {'type': 'task_started', 'turn_id': TURN}),
        ('turn_context', {'turn_id': TURN, 'model': MODEL}),
        ('response_item', {'text': 'do-not-store-this-body'}),
        ('token_usage_record', {'thread_id': THREAD, 'turn_id': TURN, 'response_id': 'a',
                                'usage': counters, 'turn_token_usage': counters, 'thread_token_usage': counters,
                                'actual_service_tier': 'priority', 'prompt_cache_retention': '12h'}),
        ('event_msg', {'type': 'task_complete', 'turn_id': TURN, 'duration_ms': 465, 'time_to_first_token_ms': 132})]
    return b''.join((json.dumps({'timestamp': '2026-12-09T00:00:00Z', 'type': kind, 'payload': payload})+'\n').encode()
                    for kind, payload in rows)


class GaugeLedgerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.folder = self.home / 'sessions/2026/12/09'
        self.folder.mkdir(parents=True)
        self.path = self.folder / ('rollout-sample-' + THREAD + '.jsonl')
        self.data = self.home / 'data'
        self.env = patch.dict(os.environ, {'CODEX_HOME': str(self.home), 'TOKENLENS_DATA': str(self.data)})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_63_standard_fast_batch_boundary_cache_ttl_and_unsupported_tiers(self):
        for length, ttl, amount in [(272000, None, '5.56'), (272001, '30m', '9.120016'),
                                    (272000, '12h', '6.28'), (272001, '12h', '10.560016')]:
            seg = {'model': MODEL, 'provider': 'openai', 'request_known': True,
                   'cache_write_known': True, 'cache_retention': ttl,
                   'usage': {**COUNTS, 'input_tokens': length, 'total_tokens': length + 100000}}
            for name, factor in [('standard', '1'), ('fast', '2'), ('batch', '0.5')]:
                self.assertEqual(meter.Prices(tier=name).cost(seg), (Decimal(amount)*Decimal(factor), None))
            for name in ['ultrafast', 'flex']:
                self.assertIsNone(meter.Prices(tier=name).cost(seg)[0])
        seg['cache_retention'] = 'unknown'
        self.assertIsNone(meter.Prices().cost(seg)[0])
        for alias in ['gpt-6.3', 'gpt-6.3-astra-preview', 'gpt-6.3-sol']:
            self.assertIsNone(meter.Prices().cost({**seg, 'model': alias, 'cache_retention': None})[0])

    def test_identical_local_account_budget_and_split_parts(self):
        self.path.write_bytes(transcript())
        for _ in range(2):
            local = usage_dispatch.dispatch({'operation': 'thread', 'thread_id': THREAD})
            account = usage_dispatch.dispatch({'operation': 'account'})
            budget = usage_dispatch.dispatch({'operation': 'account', 'request': {'conversationId': THREAD}})
            total = local['total']
            self.assertAlmostEqual(total['amount'], 12.56)
            self.assertEqual(total['estimatedTierRequests'], 0)
            self.assertEqual(total['extendedWriteTokens'], 72000)
            self.assertEqual(total['requestCount'], 1)
            self.assertEqual(total['costParts'], {'input': 1.6, 'cached_input': .08, 'cache_write': 2.88, 'output': 8.0})
            self.assertEqual(local['turns'][0]['amount'], total['amount'])
            for other in [account, budget]:
                self.assertEqual(Decimal(other['total']['amount']), Decimal('12.56'))
                self.assertEqual(other['total']['totalTokens'], 372000)

    def test_mixed_contexts_not_aggregated_before_pricing(self):
        rows = transcript().splitlines(keepends=True)
        request = json.loads(rows[-2])
        request['payload'].update(response_id='b', actual_service_tier='standard',
                                  prompt_cache_retention='30m', turn_token_usage=meter.add(COUNTS, COUNTS),
                                  thread_token_usage=meter.add(COUNTS, COUNTS))
        self.path.write_bytes(b''.join(rows[:-1]) + json.dumps(request).encode() + b'\n' + rows[-1])
        turn = usage_dispatch.dispatch({'operation': 'thread','thread_id': THREAD})['turns'][0]
        self.assertEqual(turn['requestCount'], 2)
        self.assertEqual(turn['longContextRequests'], 0)
        self.assertAlmostEqual(turn['amount'], 12.56 + 5.56)
        self.assertEqual(turn['serviceTiers'], ['fast','standard'])

    def test_csv_and_panel_explain_the_same_charge_and_default_cache_policy(self):
        self.path.write_bytes(transcript())
        query={'operation':'account','request':{'exportFormat':'csv'}}
        account=usage_dispatch.dispatch(query)
        row=next(csv.DictReader(io.StringIO(account['export']['data'])))
        self.assertEqual(Decimal(row['amount']),sum(Decimal(row[k]) for k in
            ('inputUsd','cacheReadUsd','cacheWriteUsd','outputUsd')))
        self.assertEqual(row['cacheRetention'],'12h')
        self.assertEqual(account['total']['extendedWriteTokens'],72000)
        self.assertEqual(account['total']['defaultWriteTokens'],0)
        self.path.write_bytes(transcript().replace(b', "prompt_cache_retention": "12h"',b''))
        latest=usage_dispatch.dispatch(query)['total']
        self.assertEqual(latest['defaultWriteTokens'],72000)
        turn=usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})['turns'][0]
        self.assertEqual(turn['rateCards'][0]['longContextThreshold'],272000)
        self.assertEqual(turn['defaultWriteTokens'],latest['defaultWriteTokens'])
        self.assertEqual(Decimal(latest['amount']),Decimal('11.12'))

    def test_stream_preserves_record_arrays_unicode_and_empty_results(self):
        self.path.write_bytes(transcript())
        for extra in ({}, {'search': '不存在的项目🧪'}):
            for fmt in ('csv', 'json'):
                spec = dict(extra, exportFormat=fmt, tier='observed', _summaryOnly=True,
                            recordLimit=0, includeUnresolved=True)
                regular = account_usage.snapshot(spec)
                output = io.StringIO()
                usage_dispatch.stream_export(spec, output)
                header, data = output.getvalue().split('\n', 1)
                self.assertEqual(json.loads(header)['recordCount'], 0 if extra else 1)
                if fmt == 'json':
                    actual = json.loads(data)
                    expected = regular['export']['data']
                    for name in ['records', 'unresolvedRecords', 'timeUnattributedRecords', 'pricing', 'period']:
                        self.assertEqual(actual[name], expected[name])
                else:
                    self.assertEqual(data, regular['export']['data'])

    def test_reprices_legacy_cache_without_source_changes(self):
        self.path.write_bytes(transcript())
        old = meter.Prices(tier='observed')
        del old.data['models'][MODEL]
        with patch.object(meter,'Prices',return_value=old):
            self.assertIsNone(usage_dispatch.dispatch({'operation':'account'})['total']['amount'])
        after = usage_dispatch.dispatch({'operation':'account'})
        self.assertEqual(after['coverage']['bytesRead'], 0)
        self.assertEqual(Decimal(after['total']['amount']), Decimal('12.56'))
        self.assertEqual(self.path.read_bytes(), transcript())

    def test_one_read_for_quota_windows_including_exclusive_end(self):
        self.path.write_bytes(transcript())
        periods = [
            {'startAt':'2026-12-08T16:00:00-08:00','endAt':'2026-12-09T00:00:00-08:00'},
            {'startAt':'2026-12-08T00:00:00Z','endAt':'2026-12-09T00:00:00Z'},
            {'startAt':'2026-11-01T00:00:00-07:00','endAt':'2026-12-10T00:00:00-08:00',
             'timezone':'America/Los_Angeles'}]
        with patch.object(account_usage,'read_ledger',wraps=account_usage.read_ledger) as read:
            results = usage_dispatch.dispatch({'operation':'periods','request':{'periods':periods}})
            self.assertEqual(read.call_count, 1)
        self.assertEqual([r['recordCount'] for r in results],[1,0,1])
        for query, item in zip(periods, results):
            comparable=usage_dispatch.dispatch({'operation':'account','request':query})
            self.assertEqual(item['total'], comparable['total'])
        for invalid in ([], periods*2, [{'project':'private'}]):
            with self.assertRaises(ValueError):
                account_usage.period_summaries(invalid)

    def test_seed_uses_only_selected_verified_files_and_detects_replacement(self):
        self.path.write_bytes(transcript())
        unrelated = self.path.with_name(self.path.name.replace(THREAD,NEXT))
        unrelated.write_bytes(transcript().replace(THREAD.encode(),NEXT.encode()))
        self.assertEqual(usage_dispatch.dispatch({'operation':'account'})['recordCount'],2)
        with patch.object(account_usage,'scan_file',side_effect=AssertionError('rescan')):
            first=usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})
        self.assertAlmostEqual(first['total']['amount'],12.56)
        with closing(sqlite3.connect(self.data/'agents.sqlite3')) as db:
            self.assertEqual(db.execute('SELECT path FROM account_records').fetchall(),[(str(self.path.resolve()),)])
        self.path.write_bytes(transcript(meter.add(COUNTS, COUNTS)))
        second=usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})
        self.assertEqual(second['total']['totalTokens'],744000)
        self.assertEqual(second['total']['requestCount'],1)

    def test_seed_revalidates_anchor_before_reading_appended_suffix(self):
        self.path.write_bytes(transcript())
        usage_dispatch.dispatch({'operation':'account'})
        rows=transcript().splitlines(keepends=True)
        request=json.loads(rows[-2])
        request['payload'].update(response_id='next',turn_token_usage=meter.add(COUNTS,COUNTS),
                                  thread_token_usage=meter.add(COUNTS,COUNTS))
        suffix=json.dumps(request).encode()+b'\n'
        with self.path.open('ab') as out:
            out.write(suffix)
        sizes=[]
        scan=account_usage.scan_file
        def measure(*args,**kwargs):
            state, amount=scan(*args,**kwargs)
            sizes.append(amount)
            return state, amount
        with patch.object(account_usage,'scan_file',side_effect=measure):
            result=usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})
        self.assertEqual(result['total']['requestCount'],2)
        self.assertEqual(sizes,[len(suffix)])

    def test_archived_inherited_prefix_only_is_distinct_from_missing_data(self):
        meta={'type':'session_meta','ordinal':0,'payload':{'id':THREAD,'subagent_history_start_ordinal':2}}
        history={'type':'turn_context','ordinal':1,'payload':{'turn_id':NEXT,'model':MODEL}}
        self.path.write_bytes(b''.join(json.dumps(row).encode()+b'\n' for row in [meta,history]))
        self.assertNotEqual(usage_dispatch.dispatch({'operation':'account'})['threads'][0]['usageStatus'],'inherited-only')
        archive=self.home/'archived_sessions'/self.path.name
        archive.parent.mkdir()
        self.path.rename(archive)
        view=usage_dispatch.dispatch({'operation':'account'})
        self.assertEqual(view['threads'][0]['usageStatus'],'inherited-only')
        self.assertEqual(view['recordCount'],0)
        self.assertIsNone(view['total']['amount'])
        with archive.open('ab') as f:
            f.write(b'{')
        self.assertNotEqual(usage_dispatch.dispatch({'operation':'account'})['threads'][0]['usageStatus'],'inherited-only')

    def test_unchanged_legacy_heartbeat_does_not_bill_or_invalidate(self):
        rows=transcript().splitlines(keepends=True)
        def legacy(total,last):
            return json.dumps({'timestamp':'2026-12-09T00:00:00Z','type':'event_msg',
                'payload':{'type':'token_count','info':{'total_token_usage':total,'last_token_usage':last}}}).encode()+b'\n'
        heartbeat={**meter.zero(),'total_tokens':15000}
        self.path.write_bytes(b''.join(rows[:3])+legacy(COUNTS,COUNTS)+legacy(COUNTS,heartbeat))
        report=usage_dispatch.dispatch({'operation':'account'})
        self.assertEqual(report['recordCount'],1)
        self.assertEqual(report['total']['totalTokens'],372000)
        self.assertNotIn('invalid-telemetry-record',report['coverage']['issues'])
        with self.path.open('ab') as f:
            f.write(legacy(meter.add(COUNTS,COUNTS),heartbeat))
        self.assertIn('invalid-telemetry-record',usage_dispatch.dispatch({'operation':'account'})['coverage']['issues'])

    def test_background_index_does_not_stop_in_the_middle_of_a_large_complete_line(self):
        payload=transcript().replace(b'do-not-store-this-body',b'x'*13000)
        for compressed in (False,True):
            if compressed and zstd is None:
                continue
            with self.subTest(compressed=compressed):
                path=self.path.with_suffix('.jsonl.zst') if compressed else self.path
                path.write_bytes(zstd.compress(payload) if compressed else payload)
                with patch.object(meter,'MAX_LINE',1024),patch.object(account_usage,'MAX_SCAN_BYTES',1700):
                    passes=0
                    while passes<24:
                        scan=usage_dispatch.dispatch({'operation':'index'})
                        passes+=1
                        self.assertEqual(scan['filesWithPendingTail'],0,'unread bytes are not a torn tail')
                        if not (scan['filesDeferred'] or scan['filesCatchupPending']):
                            break
                self.assertGreater(passes,2)
                self.assertTrue(scan['scanCaughtUp'])
                result=usage_dispatch.dispatch({'operation':'account'})
                self.assertEqual(result['coverage']['bytesRead'],0)
                self.assertEqual(result['total']['totalTokens'],372000)
                path.unlink()

    def test_unreadable_or_replaced_deferred_file_never_reuses_previous_charges(self):
        self.path.write_bytes(transcript())
        self.assertEqual(usage_dispatch.dispatch({'operation':'account'})['recordCount'],1)
        self.path.write_bytes(transcript(meter.add(COUNTS,COUNTS)))
        with patch.object(account_usage,'MAX_SCAN_BYTES',0):
            dropped=usage_dispatch.dispatch({'operation':'account'})
        self.assertEqual(dropped['coverage']['filesDeferred'],1)
        self.assertEqual(dropped['recordCount'],0)
        self.assertIsNone(dropped['total']['amount'])
        with patch.object(account_usage,'scan_file',side_effect=OSError()):
            failed=usage_dispatch.dispatch({'operation':'account'})
        self.assertIn('transcript-unreadable',failed['coverage']['issues'])
        self.assertFalse(failed['coverage']['localScanComplete'])
        self.assertEqual(failed['recordCount'],0)
        recovered=usage_dispatch.dispatch({'operation':'account'})
        self.assertEqual(recovered['total']['totalTokens'],744000)
        self.assertEqual(recovered['recordCount'],1)

    @unittest.skipIf(zstd is None, 'Use Python 3.14+ or install backports.zstd')
    def test_zstd_transition_archives_resumption_dedup_and_no_plaintext(self):
        self.path.write_bytes(transcript())
        with closing(sqlite3.connect(self.home/'state_5.sqlite')) as db, db:
            db.execute('CREATE TABLE threads(id, name, title, rollout_path)')
            db.execute('INSERT INTO threads VALUES (?,?,?,?)',(THREAD,'safe','private',str(self.path)))
        self.assertEqual(usage_dispatch.dispatch({'operation':'account'})['recordCount'], 1)
        archive = self.path.with_suffix('.jsonl.zst')
        # Real readers must also handle multiple frames and a cursor mid-line.
        archive.write_bytes(zstd.compress(transcript()[:300])+zstd.compress(transcript()[300:]))
        self.assertEqual(usage_dispatch.dispatch({'operation':'account'})['recordCount'], 1)
        self.path.unlink()
        local = usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})
        self.assertEqual(local['total']['amount'],12.56)
        self.assertEqual(local['turns'][0]['performance']['firstTokenMs'],132)
        with patch.object(account_usage,'MAX_SCAN_BYTES',128):
            fresh_data = self.home/'fresh'
            for _ in range(20):
                account=account_usage.snapshot({'tier':'observed'},self.home,fresh_data)
                if account['coverage']['scanCaughtUp']:break
        self.assertTrue(account['coverage']['scanCaughtUp'])
        self.assertEqual(account['recordCount'],1)
        self.assertEqual(account['coverage']['missingLocalThreads'],0)
        archived = self.home/'archived_sessions'/archive.name
        archived.parent.mkdir()
        archive.rename(archived)
        self.assertEqual(usage_dispatch.dispatch({'operation':'thread','thread_id':THREAD})['total']['totalTokens'],372000)
        self.assertTrue(usage_dispatch.dispatch({'operation':'account'})['threads'][0]['archived'])
        self.assertFalse(self.path.exists())
        for db in self.data.glob('*.sqlite3'):
            self.assertNotIn(b'do-not-store-this-body', db.read_bytes())

    @unittest.skipIf(zstd is None, 'Use Python 3.14+ or install backports.zstd')
    def test_truncated_zstd_is_not_a_complete_ledger(self):
        archive = self.path.with_suffix('.jsonl.zst')
        archive.write_bytes(zstd.compress(transcript())[:-8])
        report = usage_dispatch.dispatch({'operation':'account'})
        self.assertFalse(report['coverage']['localScanComplete'])
        self.assertIsNone(report['total']['amount'])
        archive.write_bytes(zstd.compress(transcript()))
        self.assertEqual(usage_dispatch.dispatch({'operation':'account'})['recordCount'], 1)

    def event(self, position=2, turn=TURN, tier='fast', model=MODEL):
        wire = lambda scale: dict(zip(cloud_usage.FIELDS, [n*scale for n in COUNTS.values()]))
        return {'threadId':THREAD,'turnId':turn,'model':model,'tier':tier,'last':wire(1),'total':wire(position),
                'at':1796780666000,'metadata':'do-not-save','content':'secret','authToken':'my-private-bearer'}

    def cloud(self, events=None, key='a'):
        return usage_dispatch.dispatch({'operation':'cloud','request':{'ledgerKey':key*64,
            'threadId':THREAD,'events':events or []}})

    def test_cloud_gap_deduplication_account_scope_repricing_and_no_content(self):
        self.assertEqual(self.cloud([self.event(), self.event(), self.event(2, NEXT)])['accepted'],1)
        self.assertEqual(self.cloud([self.event(3,NEXT,None),self.event(4,NEXT,'fast')])['accepted'],2)
        a = self.cloud()
        self.assertEqual(a['threads'][THREAD]['reportedTokens'], 4*372000)
        self.assertEqual(a['threads'][THREAD]['unassignedTokens'], 372000)
        self.assertTrue(a['turns'][TURN]['partial'])
        self.assertFalse(a['turns'][NEXT]['partial'])
        self.assertEqual(a['turns'][NEXT]['estimatedTierRequests'],1)
        self.assertEqual(a['turns'][TURN]['amount'],11.12)
        self.assertEqual(a['turns'][NEXT]['amount'],16.68)
        self.assertEqual(a['threads'][THREAD]['amount'],27.8)
        self.assertEqual(self.cloud(key='b')['turns'],{})
        self.assertEqual(self.cloud()['threads'],a['threads'])
        with self.assertRaises(ValueError):
            cloud_usage.dispatch({'ledgerKey':'../../private'})
        for f in (self.data/'cloud-usage-v1').glob('*.sqlite3'):
            for forbidden in (b'my-private-bearer',b'do-not-save',b'secret'):
                self.assertNotIn(forbidden,f.read_bytes())
            self.assertEqual(f.stat().st_mode & 0o777,0o600)

    def test_cloud_rejects_invalid_values_and_never_fabricates_unpriced_costs(self):
        event=self.event()
        bad=[None,{},dict(event,threadId='../..'),dict(event,at=True),dict(event,last=dict(event['last'],inputTokens=-100))]
        self.assertEqual(self.cloud([*bad,self.event(1,tier='ultrafast'),self.event(2,model='gpt-new')])['accepted'],2)
        total=self.cloud()['threads'][THREAD]
        self.assertEqual(total['totalTokens'],2*372000)
        self.assertIsNone(total['knownUsd'])
        self.assertIsNone(total['amount'])
        self.assertEqual(self.cloud([self.event(3)])['accepted'],1)
        self.assertEqual(self.cloud()['threads'][THREAD]['knownUsd'],11.12)

    def test_cloud_new_turn_counter_restarts_are_scoped_and_replay_safe(self):
        first=self.event(80)
        self.assertEqual(self.cloud([first])['accepted'],1)
        started=first['at']+20000
        def fresh(n):
            return dict(self.event(n,NEXT),turnStartedAt=started,at=started+n*1000)
        self.assertEqual(self.cloud([fresh(80)])['accepted'],0)
        self.assertEqual(self.cloud([fresh(1),fresh(2),fresh(1),first])['accepted'],2)
        rollup=self.cloud()
        self.assertEqual(rollup['turns'][NEXT]['requestCount'],2)
        total=rollup['threads'][THREAD]
        self.assertEqual(total['requestCount'],3)
        self.assertEqual(total['reportedTokens'],2*372000)
        self.assertEqual(total['unassignedTokens'],79*372000)
        self.assertEqual(total['counterResets'],1)
        self.assertTrue(total['partial'])
        self.assertEqual(total['amount'],33.36)

    def test_cloud_overlap_reset_conflict_and_simultaneous_tasks(self):
        first=self.event(2)
        second=dict(self.event(1,NEXT),threadId=NEXT)
        self.assertEqual(self.cloud([first,second])['accepted'],2)
        all_threads=cloud_usage.dispatch({'ledgerKey':'a'*64,'threadId':THREAD,'includeSummaries':True})
        self.assertEqual(set(all_threads['threads']),{THREAD,NEXT})
        self.assertEqual(set(all_threads['turns']),{TURN})
        self.assertEqual(set(self.cloud()['threads']),{THREAD})
        self.assertEqual(self.cloud([self.event(1),dict(self.event(3),last=first['total'])])['accepted'],0)
        self.assertEqual(self.cloud()['threads'][THREAD]['amount'],11.12)
        self.assertEqual(self.cloud([dict(first,last=first['total'])])['accepted'],0)
        summary=self.cloud()['threads'][THREAD]
        self.assertIsNone(summary['amount'])
        self.assertTrue(summary['partial'])
        self.assertEqual(summary['unassignedTokens'],2*372000)
        self.assertEqual(self.cloud([self.event(3,NEXT)])['accepted'],1)
        self.assertEqual(self.cloud()['threads'][THREAD]['amount'],11.12)
