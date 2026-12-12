import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCloudUsageReader, reconcileCloudCosts } from '../src/cloud-usage.mjs';

const uuid = digit => '00000000-0000-4000-8000-00000000000' + digit;
const threadId = uuid(1), otherThreadId = uuid(2);
const complete = { id: uuid(3), status: 'completed', startedAt: 1794613708 };
const missing = { id: uuid(4), status: 'completed' };
const running = { id: uuid(5), status: 'inProgress' };
const newest = { id: uuid(6), status: 'completed' };
const cost = (turn, micros, settled = ['response-a']) => ({
  turn_id: turn.id, model: 'gpt-6.1-sol', estimated_usage_usd_micros: micros, settled_response_ids: settled,
});
const result = (...turns) => ({ threads: [{ thread_id: threadId, turns }] });

test('task picker skips empty filtered pages, bounds requests and rejects cursor loops', async () => {
  const requests=[];
  const reader=createCloudUsageReader({login:async()=>({}),history:async(_,run)=>run(async(method,args)=>{
    assert.equal(method,'thread/list');assert.ok(args.archived);
    requests.push(args.cursor);
    if(!args.cursor)return {data:[],nextCursor:'second'};
    if(args.cursor==='second')return {data:[],nextCursor:'third'};
    if(args.cursor==='third')return {data:[{id:threadId,name:'archived'}],nextCursor:'second'};
    return {data:[],nextCursor:args.cursor+'x'};
  })});
  const ready=await reader.list({archived:true});
  assert.equal(ready.threads[0]?.id,threadId);assert.equal(ready.nextCursor,null);
  assert.deepEqual(requests,[undefined,'second','third']);
  const skipped=await reader.list({archived:true,cursor:'x'});
  assert.deepEqual(skipped.threads,[]);assert.equal(skipped.nextCursor,'xxxx');
  assert.equal(requests.length,6);
});

test('matches exact thread and turn, preserving zero and hiding unverified amounts', () => {
  const rows = reconcileCloudCosts(threadId, [complete, missing, running, newest], {
    threads: [
      { thread_id: otherThreadId, turns: [cost(missing, 850000)] },
      { thread_id: threadId, turns: [
        cost(complete, 0, ['r', 'r']), cost(running, 2500), cost(newest, 1, []),
      ] },
    ],
  });
  assert.deepEqual(rows.map(row => row.usdMicros), [0, null, null, null]);
  assert.equal(rows[0].settledResponses, 1);
  assert.equal(reconcileCloudCosts(threadId, [complete], result(cost(complete, 5), cost(complete, 8)))[0].usdMicros, null);
});

test('cloud billing takes its IDs from paginated hosted history and retains priced turns across transient errors', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gauge-cloud-ledger-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let workspace = 'workspace-one', estimateStatus = 'ok';
  const reader = createCloudUsageReader({
    dataDir,
    identity: () => workspace,
    login: async () => ({ ledgerKey: workspace, token: 'fixture-private-bearer' }),
    history: async (_, run) => run(async (method, args) => {
      if (method === 'thread/list') return {
        data: [{ id: threadId, name: '云端测试', turns: ['private contents'] }], nextCursor: 'task-page-two',
      };
      if (method === 'thread/read') return { thread: { id: threadId, name: '云端测试' } };
      assert.equal(method, 'thread/turns/list');
      assert.equal(args.threadId, threadId);
      assert.equal(args.itemsView, 'notLoaded');
      return args.cursor === 'earlier' ? { data: [complete] } : { data: [newest, missing], nextCursor: 'earlier' };
    }),
    estimates: async (_, suppliedThread, ids) => {
      assert.equal(suppliedThread, threadId);
      if (estimateStatus === 'denied') throw Object.assign(new Error('403'), { code: 'billing_access_unavailable' });
      if (estimateStatus === 'offline') throw new Error('offline');
      if (estimateStatus === 'unsettled') return result(cost(newest, 123, []));
      if (estimateStatus === 'ambiguous') return result(cost(newest, 987),cost(newest, 456));
      return ids.includes(complete.id) ? result(cost(complete, 36000)) : result(cost(newest, 1250000));
    },
  });
  assert.deepEqual((await reader.list()).threads, [{ id: threadId, title: '云端测试' }]);
  const first = await reader.turns({ threadId });
  assert.deepEqual(first.turns.map(turn => turn.usdMicros), [1250000, null]);
  assert.equal(first.nextCursor, 'earlier');
  const earlier = await reader.turns({ threadId, cursor: first.nextCursor });
  assert.equal(earlier.turns[0].usdMicros, 36000);
  const dir = join(dataDir, 'cloud-turn-costs', workspace, threadId);
  assert.equal((await readdir(dir)).length, 2);
  const saved = await readFile(join(dir, newest.id + '.json'), 'utf8');
  assert.doesNotMatch(saved, /fixture-private-bearer|private contents|response-a/);
  estimateStatus = 'offline';
  const fallback = await reader.turns({ threadId });
  assert.equal(fallback.turns[0].usdMicros, 1250000);
  assert.equal(fallback.turns[0].saved, true);
  for(const state of ['unsettled','ambiguous']){
    estimateStatus=state;
    const latest=await reader.turns({threadId});
    assert.equal(latest.turns[0].usdMicros,null,'an explicit invalidation beats older settled evidence');
    assert.equal(latest.turns[0].saved,undefined);
  }
  estimateStatus = 'denied';
  assert.equal((await reader.turns({ threadId })).turns[0].usdMicros, null);
  assert.equal((await reader.turns({ threadId })).billingStatus, 'billing_access_unavailable');
  workspace = 'workspace-two';
  estimateStatus = 'offline';
  assert.equal((await reader.turns({ threadId })).turns[0].usdMicros, null);
});
