import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createAccountPages, createIndexer, previewSnapshot } from '../src/account-pages.mjs';
import { createExportStream } from '../src/export-stream.mjs';
import { createIntegration } from '../src/integration-adapter.mjs';

test('panel bootstrap bounds large histories, preserving true totals and the full source',()=>{
  const accountUsage={threadCount:1952,nextOffset:null,conversations:Array.from({length:1952},
    (_,i)=>({threadId:'x'+i,title:'会话 '+i})),byProject:[{id:'p'}],summary:{requestCount:140000}};
  const initial=previewSnapshot({accountUsage,quota:{weekly:{usedPercent:41}}});
  assert.equal(initial.accountUsage.conversations.length,80);
  assert.equal(initial.accountUsage.threadCount,1952);
  assert.equal(initial.accountUsage.nextOffset,80);
  assert.equal(initial.accountUsage.summary.requestCount,140000);
  assert.equal(initial.quota.weekly.usedPercent,41);
  assert.equal(initial.accountUsage.byProject,undefined);
  assert.equal(accountUsage.conversations.length,1952);
  assert.equal(accountUsage.nextOffset,null);
  assert.equal(previewSnapshot(null),null);
});

test('stable pagination during new telemetry, filters and session invalidation',async()=>{
  let reads=0,accountId='a',clock=100,saved;
  const account=async request=>{
    assert.equal(request._panel,true);reads++;
    return {threadCount:6,conversations:Array.from({length:6},(_,n)=>({threadId:String(n),
       title:'会话 '+n,project:'test',total:{amount:n,requestCount:1},private:'should not travel'}))};
  };
  const snapshot={token:()=>accountId,save:async(_,value)=>{saved=value;}};
  const page=createAccountPages({account,snapshot,now:()=>clock});
  const first=await page({limit:2});
  assert.equal(saved.conversations.length,6);
  assert.equal(first.conversations[0].private,undefined);
  assert.equal(first.nextOffset,2);
  const next=await page({pageToken:first.pageToken,limit:2,offset:2});
  assert.equal(next.conversations[0].threadId,'2');
  await assert.rejects(page({pageToken:first.pageToken,startAt:2,offset:2}));
  const end=await page({pageToken:next.pageToken,offset:4,limit:2});
  assert.equal(end.nextOffset,null);assert.equal(end.pageToken,null);
  assert.equal(reads,1);
  accountId='b';await assert.rejects(page({pageToken:first.pageToken,offset:2}));
  const fresh=await page({limit:2});
  clock+=61_000;await assert.rejects(page({pageToken:fresh.pageToken,offset:2}));
  await assert.rejects(page({offset:2}));
});

test('a partially-written tail is not repeatedly indexed, deferred work progresses in bounded passes',async t=>{
  let reads=0;
  const service=createIndexer({read:async()=>({bytesRead:100,filesDeferred:++reads<2?1:0,filesWithPendingTail:1}),delay:1});
  t.after(()=>service.close());
  service.consider({filesWithPendingTail:1});
  assert.equal(reads,0);
  for(let i=0;i<5;i++)service.consider({filesCatchupPending:1});
  for(let i=0;i<30&&reads<2;i++)await delay(3);
  await delay(5);assert.equal(reads,2);
  service.consider({filesDeferred:2});service.close();
  await delay(5);assert.equal(reads,2);
});

function engine(text,exit=0) {
  const child=new EventEmitter();
  child.stdout=new PassThrough();child.stdout.setEncoding('utf8');child.exitCode=null;
  child.kill=()=>{child.exitCode=-1;child.stdout.destroy();};
  const input=Buffer.from(JSON.stringify({format:'json',mimeType:'application/json',status:'partial'})+'\n'+text);
  let at=0;
  const push=()=>{
    if(child.exitCode!==null)return;
    if(at<input.length){child.stdout.write(input.subarray(at,at+9));at+=9;setImmediate(push);}
    else {child.stdout.end();child.exitCode=exit;child.emit('close',exit);}
  };
  setImmediate(push);
  return child;
}
test('chunked export respects UTF-8 boundaries, one-use cursors, failed engines and login changes',async t=>{
  const payload=JSON.stringify({records:Array(7).fill(['参数🧪','mixed','中文'])});
  let profile='first',status=0;
  const stream=createExportStream({identity:()=>profile,start:()=>engine(payload,status),chunkSize:32});
  t.after(()=>stream.close());
  let page=await stream.next({exportFormat:'json'}),data=page.content;
  const used=page.nextCursor;
  assert.ok(used);
  while(page.nextCursor){
    page=await stream.next({},page.nextCursor);data+=page.content;
  }
  assert.equal(data,payload);await assert.rejects(stream.next({},used));
  const second=await stream.next({exportFormat:'json'});
  profile='other';await assert.rejects(stream.next({},second.nextCursor));
  status=1;
  await assert.rejects((async()=>{
    let row=await stream.next({exportFormat:'json'});
    while(row.nextCursor)row=await stream.next({},row.nextCursor);
  })());
});

test('slow stream reports progress without restarting the scan or duplicating bytes',async t=>{
  let calls=0,profile='first';
  const child=new EventEmitter();
  child.stdout=new PassThrough();child.stdout.setEncoding('utf8');child.exitCode=null;
  child.kill=()=>{child.exitCode=-1;child.stdout.destroy();};
  const stream=createExportStream({identity:()=>profile,start:()=>{calls++;return child;},pollMs:5,chunkSize:8});
  t.after(()=>stream.close());
  const first=await stream.next({exportFormat:'json'});
  assert.equal(first.pending,true);assert.equal(first.content,'');assert.equal(first.format,'json');
  child.stdout.write('{"format":"json","recordCount":1}\n{"rec');
  const second=await stream.next({},first.nextCursor);
  assert.equal(second.pending,true);
  assert.notEqual(first.nextCursor,second.nextCursor);
  await assert.rejects(stream.next({},first.nextCursor));
  child.stdout.write('ords":[{"name":"数字🧪"}]}');
  child.stdout.end();child.exitCode=0;child.emit('close',0);
  let cursor=second.nextCursor,text='';
  do{const r=await stream.next({},cursor);text+=r.content;cursor=r.nextCursor;}while(cursor);
  assert.deepEqual(JSON.parse(text),{records:[{name:'数字🧪'}]});
  assert.equal(calls,1);
});

test('an abandoned or cross-account pending export releases the producer',async t=>{
  let identity='user-a',stops=0;
  const stream=createExportStream({identity:()=>identity,pollMs:4,timeout:25,start:()=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.exitCode=null;
    child.kill=()=>{child.exitCode=-1;child.stdout.destroy();child.emit('close',-1);stops++;};
    return child;
  }});
  t.after(()=>stream.close());
  const stale=await stream.next({exportFormat:'csv'});
  identity='user-b';
  await assert.rejects(stream.next({},stale.nextCursor));assert.equal(stops,1);
  const abandoned=await stream.next({exportFormat:'csv'});
  await delay(55);
  await assert.rejects(stream.next({},abandoned.nextCursor));assert.equal(stops,2);
});

test('quota periods use calendar midnight and 30 calendar days across Pacific DST',async()=>{
  const original=process.env.TZ;
  process.env.TZ='America/Los_Angeles';
  try{
    for(const [now,day,month] of [
      ['2026-03-10T18:00:00Z','2026-03-10T07:00:00.000Z','2026-02-09T08:00:00.000Z'],
      ['2026-11-03T18:00:00Z','2026-11-03T08:00:00.000Z','2026-10-05T07:00:00.000Z']]){
      const readPeriods=async requests=>{
        assert.equal(requests[0].timezone,'America/Los_Angeles');
        assert.equal(requests[0].startAt,day);assert.equal(requests[1].startAt,month);
        return requests.map(period=>({period,total:{knownUsd:'1',requestCount:1,unpricedRequests:0,totalTokens:2}}));
      };
      const integration=createIntegration({readPeriods,now:()=>new Date(now),
        readQuota:async()=>({pools:[],status:'unavailable'}),estimateCapacity:()=>({})});
      const q=await integration.quota();
      assert.equal(q.costs.today.costUsd,1);assert.equal(q.costs.last30Days.tokens,2);
    }
  }finally{if(original===undefined)delete process.env.TZ;else process.env.TZ=original;}
});
