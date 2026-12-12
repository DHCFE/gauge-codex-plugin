import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { usageEvent, watchActive, createCloudRecorder, recordedCloudView } from '../src/cloud-recorder.mjs';
import { withCloudHistory } from '../src/cloud-usage.mjs';

const uuid = n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const threadId=uuid(1), turnId=uuid(2), model='gpt-6.3-astra';
const counts={inputTokens:400,cachedInputTokens:200,cacheWriteInputTokens:40,outputTokens:20,reasoningOutputTokens:5,totalTokens:420};
const params={threadId,turnId,tokenUsage:{total:counts,last:counts}};
const binding={threadId,turnId,model,tier:'priority'};
const session={token:'not-for-storage',ledgerKey:'a'.repeat(64)};
const abortable=signal=>new Promise(resolve=>{if(signal.aborted)resolve();else signal.addEventListener('abort',resolve,{once:true});});
const home = t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'gauge-recorder-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  return dataDir;
};

test('events are turn-scoped, allowlisted and reject partial/overflowing counters',()=>{
  const valid={...params,body:'private',tokenUsage:{...params.tokenUsage,last:{...counts,content:'private'}}};
  assert.deepEqual(usageEvent(valid,binding,100),{...binding,at:100,total:counts,last:counts});
  for (const bad of [undefined,{...valid,threadId:uuid(3)},{...valid,turnId:uuid(5)}, {...valid,turnId:'../x'},
    ...[{totalTokens:421},{cachedInputTokens:361},{reasoningOutputTokens:21},{outputTokens:NaN},
      {inputTokens:'400'},{totalTokens:2**53},{cacheWriteInputTokens:-1}].map(part=>({...valid,tokenUsage:{total:counts,last:{...counts,...part}}}))])
    assert.equal(usageEvent(bad,binding),null);
  assert.equal(usageEvent(valid,{...binding,tier:'private'}).tier,'unsupported');
  assert.equal(usageEvent(valid,{...binding,model:'name with spaces'}).model,null);
});

test('Cloud-to-panel binding is exact and never adds a local mirror',()=>{
  const local={threadId,usageStatus:'waiting',live:true,turns:[]};
  const data={threadId,verifiedAt:'2026-12-11',
    threads:{[threadId]:{totalTokens:400,observedAt:30,partial:true}},
    turns:{[turnId]:{id:turnId,firstObservedAt:20,observedAt:30},[uuid(3)]:{id:uuid(3),firstObservedAt:5,observedAt:10}}};
  const view=recordedCloudView(local,{data});
  assert.equal(view.total.totalTokens,400);
  assert.equal(view.total.partial,true);
  assert.equal(view.currentTurnId,turnId);
  assert.deepEqual(view.turns.map(t=>t.id),[uuid(3),turnId]);
  for(const other of [{...local,usageStatus:'observed'},{...local,threadId:uuid(10)},{...local,scanPending:true}]){
    assert.equal(recordedCloudView(other,{data}),other);
  }
  assert.equal(recordedCloudView(local,{data,storageIssue:true}),local);
});

test('the first usage update may arrive before the warm resume reply, across successive turns',async()=>{
  const ctrl=new AbortController(),events=[];
  const thread={id:threadId,status:{type:'active'}};
  let current=turnId,notify,joins=0,unsubscribed=0;
  const history=async(_,run,options)=>{
    notify=options.notify;
    return run(async(method)=>{
      if(method==='thread/list')return {data:[thread]};
      if(method==='thread/read')return {thread};
      if(method==='thread/turns/list')return {data:[{id:current,status:'inProgress'}]};
      if(method==='thread/unsubscribe'){unsubscribed++;return {};}
      if(method==='thread/resume'){
        joins++;
        notify('thread/tokenUsage/updated',{...params,turnId:uuid(44)});
        notify('thread/tokenUsage/updated',{...params,turnId:current,private:'discard'});
        assert.equal(events.length,joins-1,'never publish before a successful warm rejoin');
        return {thread,resumeKind:'warm',model:joins===1?model:'gpt-6.2-sol',serviceTier:joins===1?'priority':'standard',modelProvider:'openai'};
      }
      throw new Error('unexpected');
    },ctrl.signal);
  };
  await watchActive({session,signal:ctrl.signal,history,pollMs:5,sample:e=>events.push(e),update:()=>{
    if(joins===1){
      current=uuid(8);
      notify('turn/started',{threadId,turn:{id:current}});
      notify('thread/tokenUsage/updated',params);
    }else ctrl.abort();
  }});
  assert.equal(unsubscribed,1);
  assert.deepEqual(events.map(e=>[e.turnId,e.model,e.tier]),[[turnId,model,'priority'],[uuid(8),'gpt-6.2-sol','standard']]);
  assert.ok(!JSON.stringify(events).includes('discard'));
});

test('a refused or stale rejoin discards any in-flight counters',async()=>{
  const ctrl=new AbortController(),events=[];
  const thread={id:threadId,status:{type:'active'}};
  const history=async(_,run,{notify})=>run(async method=>{
    if(method==='thread/list')return {data:[thread]};
    if(method==='thread/read')return {thread};
    if(method==='thread/turns/list')return {data:[{id:turnId,status:'inProgress'}]};
    if(method==='thread/resume'){
      notify('thread/tokenUsage/updated',params);
      return {thread,resumeKind:'cold',model,modelProvider:'openai'};
    }
    if(method==='thread/unsubscribe')return {};
    throw new Error('unexpected');
  },ctrl.signal);
  await watchActive({session,signal:ctrl.signal,history,pollMs:5,sample:e=>events.push(e),update:state=>{
    assert.deepEqual(state.watching,[]);ctrl.abort();
  }});
  assert.deepEqual(events,[]);
});

test('connection only rejoins an active in-progress root and drops unrelated events',async()=>{
  const ctrl=new AbortController(),calls=[],events=[],states=[];
  const thread={id:threadId,status:{type:'active'}}, inactive={id:uuid(3),status:{type:'idle'}};
  const terminal={...thread,id:uuid(4)},child={...thread,id:uuid(5),parentThreadId:threadId};
  let notify,passes=0;
  const history=async(s,run,options)=>{
    assert.equal(s,session);notify=options.notify;
    return run(async(method,args)=>{
      calls.push([method,args.threadId]);
      if(method==='thread/list'){
        if(++passes===2)return {data:[]};
        return {data:[inactive,terminal,child,thread]};
      }
      if(method==='thread/read')return {thread:{...thread,id:args.threadId}};
      if(method==='thread/turns/list'){
        assert.equal(args.itemsView,'notLoaded');
        return {data:[{id:turnId,status:args.threadId===threadId?'inProgress':'completed'}]};
      }
      if(method==='thread/resume'){
        assert.deepEqual(args,{threadId,excludeTurns:true});
        return {thread,resumeKind:'warm',model,serviceTier:'priority',modelProvider:'local'};
      }
      if(method==='thread/unsubscribe')return {};
      throw new Error('unexpected method');
    },ctrl.signal);
  };
  await watchActive({session,signal:ctrl.signal,history,pollMs:1,sample:event=>events.push(event),update:state=>{
    states.push(state);
    if(states.length===1){
      notify('thread/tokenUsage/updated',params);
      notify('thread/tokenUsage/updated',{...params,turnId:uuid(3)});
      notify('model/rerouted',{threadId,turnId,toModel:'gpt-6.2-sol'});
      notify('thread/tokenUsage/updated',params);
      notify('turn/completed',{threadId,turn:{id:turnId}});
    }else ctrl.abort();
  }});
  assert.equal(events.length,2);assert.deepEqual(events.map(e=>e.model),[model,'gpt-6.2-sol']);
  assert.deepEqual(states.map(s=>s.watching),[[threadId],[]]);
  assert.equal(calls.filter(([m])=>m==='thread/resume').length,1);
  assert.equal(calls.filter(([m])=>m==='thread/unsubscribe').length,1);
  assert.ok(!calls.some(([,id])=>[inactive.id,child.id].includes(id)));
});

test('transport strips rejoin overrides, filters content and cannot initiate or alter a turn',async()=>{
  const sent=[],notices=[];
  class FakeSocket extends EventTarget {
    constructor(url,protocols){
      super();assert.equal(url,'wss://codex-cloud-backend.chatgpt.com/');assert.ok(protocols.includes('openai-bearer.'+session.token));
      queueMicrotask(()=>this.dispatchEvent(new Event('open')));
    }
    send(message){
      const req=JSON.parse(message);sent.push(req);
      if(req.id===undefined)return;
      queueMicrotask(()=>{
        for(const data of [{id:req.id,result:{ok:true}},{method:'item/agentMessage/delta',params:{text:'private'}},
          {id:88,method:'exec/approval',params:{}},{method:'thread/tokenUsage/updated',params}]){
          this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)}));
        }
      });
    }
    close(){this.dispatchEvent(new Event('close'));}
  }
  await withCloudHistory(session,async call=>{
    for(const name of ['turn/start','turn/interrupt','thread/fork','thread/archive','config/write']){
      await assert.rejects(call(name,{threadId}));
    }
    await call('thread/resume',{threadId,cwd:'/ignored',model:'ignored',excludeTurns:false});
    await call('thread/unsubscribe',{threadId,extra:true});
  },{Socket:FakeSocket,notify:(method)=>notices.push(method)});
  assert.deepEqual(sent.map(r=>r.method),['initialize','initialized','thread/resume','thread/unsubscribe']);
  assert.deepEqual(sent[2].params,{threadId,excludeTurns:true});
  assert.deepEqual(sent[3].params,{threadId});
  assert.ok(notices.length>0&&notices.every(m=>m==='thread/tokenUsage/updated'));
  assert.ok(!JSON.stringify(sent).includes('not-for-storage'));
  await withCloudHistory(session,async call=>await assert.rejects(call('thread/resume',{threadId})),{Socket:FakeSocket});
});

test('active subscriptions precede deep history paging, bounded discovery is not a connection failure',async()=>{
  const ctrl=new AbortController(),states=[],events=[];
  const thread={id:threadId,status:{type:'active'}};
  let pages=0,joined=0;
  const history=async(_,run,{notify})=>run(async(method,args)=>{
    if(method==='thread/list'){
      pages++;
      if(pages===2){
        assert.equal(joined,1);
        notify('thread/tokenUsage/updated',params);
      }
      // Hosted history can have an empty fifth page and a valid sixth page.
      return {data:pages===5?[]:[thread],nextCursor:'page-'+pages};
    }
    if(method==='thread/read')return {thread};
    if(method==='thread/turns/list')return {data:[{id:turnId,status:'inProgress'}]};
    if(method==='thread/resume'){
      joined++;
      return {thread,resumeKind:'warm',model,modelProvider:'openai'};
    }
    throw Error('Unexpected method '+method);
  },ctrl.signal);
  await watchActive({session,signal:ctrl.signal,history,pollMs:1,sample:e=>events.push(e),update:value=>{
    states.push(value);if(states.length===2)ctrl.abort();
  }});
  assert.equal(pages,7);
  assert.equal(joined,1);
  assert.equal(events.length,1);
  assert.ok(states.every(s=>s.status==='listening'&&s.discoveryCapped));
  assert.deepEqual(states[1].watching,[threadId]);
});

test('discovery follows empty pages to an active root and stops at repeated cursors',async()=>{
  const ctrl=new AbortController(),thread={id:threadId,status:{type:'active'}};
  let pages=0,attached=0;
  const history=async(_,run)=>run(async(method,args)=>{
    if(method==='thread/list'){
      pages++;
      if(!args.cursor)return {data:[],nextCursor:'next'};
      return {data:[thread],nextCursor:'next'};
    }
    if(method==='thread/read')return {thread};
    if(method==='thread/turns/list')return {data:[{id:turnId,status:'inProgress'}]};
    if(method==='thread/resume'){attached++;return {thread,resumeKind:'warm',model,modelProvider:'openai'};}
    throw new Error('unexpected');
  },ctrl.signal);
  await watchActive({session,signal:ctrl.signal,history,update:state=>{
    assert.deepEqual(state.watching,[threadId]);assert.equal(state.status,'limited');ctrl.abort();
  }});
  assert.equal(pages,2);assert.equal(attached,1);
});

for(const alreadyOpen of [true,false])test('automatic peer handoff when the other panel opened '+(alreadyOpen?'before':'after')+' recording was enabled',async t=>{
  const dataDir=home(t);let listening=0,opened=0;
  const opts={dataDir,retryMs:10000,identity:()=> 'same',login:async()=>session,
    telemetry:async()=>({}),observe:async({signal,update})=>{
      opened++;listening++;
      update({status:'listening',watching:[]});
      await abortable(signal);listening--;
    }};
  const first=createCloudRecorder(opts),second=createCloudRecorder(opts);
  t.after(async()=>{await first.close();await second.close();});
  if(alreadyOpen)second.start();
  await first.setEnabled(true);if(!alreadyOpen)second.start();
  assert.equal(listening,1);
  await first.close();
  for(let i=0;i<100&&opened<2;i++)await delay(15);
  assert.equal(opened,2);
  assert.equal(listening,1);
  assert.equal(second.status().status,'listening');
});

test('idle polling reuses the exact Cloud view until a write, account change or expiry',async t=>{
  const dataDir=home(t),dir=join(dataDir,'cloud-usage-v1');
  mkdirSync(dir);
  const path=join(dir,session.ledgerKey+'.sqlite3');
  writeFileSync(path,'initial');
  let reads=0,clock=1,identity='one';
  const recorder=createCloudRecorder({dataDir,identity:()=>identity,now:()=>clock,
    login:async()=>session,telemetry:async()=>({reads:++reads})});
  t.after(()=>recorder.close());
  const read=async(id=threadId,all=true)=>(await recorder.snapshot(id,all)).data.reads;
  assert.equal(await read(),1);
  clock+=4000;
  assert.equal(await read(),1);
  assert.equal(await read(threadId,false),2);
  assert.equal(await read(uuid(3)),3);
  appendFileSync(path,'updated by another panel');
  assert.equal(await read(uuid(3)),4);
  assert.equal(await read(uuid(3)),4);
  writeFileSync(path+'-journal','busy');
  assert.equal(await read(uuid(3)),5);
  rmSync(path+'-journal');
  assert.equal(await read(uuid(3)),6);
  identity='two';
  assert.equal(await read(uuid(3)),7);
  clock+=31000;
  assert.equal(await read(uuid(3)),8);
  rmSync(path);
  assert.equal(await read(uuid(3)),9);
});

test('disabled by default, durable consent, scoped single owner, peer handoff, disable and logout',async t=>{
  const dataDir=home(t);
  let identity='account-a',opens=0,loginCalls=0,received=0,last;
  const opts={dataDir,identity:()=>identity,login:async()=>{loginCalls++;return session;},
    observe:async({signal,update,sample})=>{last=sample;opens++;update({status:'listening',watching:[threadId]});await abortable(signal);},
    telemetry:async(op,q)=>{
      assert.equal(op,'cloud');assert.equal(q.ledgerKey,session.ledgerKey);
      if(q.events)received+=q.events.length;return {threads:{},turns:{},accepted:q.events?.length};
    }};
  const a=createCloudRecorder(opts),b=createCloudRecorder(opts);
  t.after(async()=>{await a.close();await b.close();});
  a.start();b.start();
  assert.equal(loginCalls,0);assert.equal(a.status().enabled,false);
  await a.setEnabled(true);b.start();
  assert.equal(opens,1);assert.equal(b.status().status,'listening');
  last(usageEvent(params,binding));
  await a.snapshot(threadId);
  assert.equal(received,1);
  await a.close();b.start();await delay(1);
  assert.equal(opens,2);
  identity='account-b';last(usageEvent(params,binding));b.start();await delay(1);
  assert.equal(b.status().enabled,false);
  assert.equal(received,1);
  identity='account-a';b.start();await delay(1);
  assert.equal(b.status().enabled,true);
  await b.setEnabled(false);
  assert.equal(b.status().enabled,false);
  for(const name of readdirSync(dataDir)){
    const path=join(dataDir,name);
    assert.equal(statSync(path).mode & 0o777,0o600);
    assert.doesNotMatch(readFileSync(path,'utf8'),/not-for-storage|private/);
  }
});

test('disable supersedes a delayed login, shutdown aborts, retries a failed flush',async t=>{
  const dataDir=home(t);let releaseLogin,callback,writes=0;
  const recorder=createCloudRecorder({dataDir,identity:()=>'one',login:()=>new Promise(resolve=>{releaseLogin=resolve;}),
    observe:async({sample,signal})=>{callback=sample;await abortable(signal);},
    telemetry:async(_,q)=>{if(q.events){writes++;if(writes===1)throw Error('offline');}return {};}});
  t.after(()=>recorder.close());
  const delayed=recorder.setEnabled(true);
  await recorder.setEnabled(false);releaseLogin(session);
  assert.equal((await delayed).enabled,false);
  const enabled=recorder.setEnabled(true);
  releaseLogin(session);await enabled;callback(usageEvent(params,binding));
  await recorder.snapshot();
  assert.equal(recorder.status().storageIssue,true);
  await recorder.close();assert.equal(writes,2);
});

test('network failure reconnects with bounded backoff and a fresh managed login',async t=>{
  const dataDir=home(t);
  let attempts=0, clock=1500, logins=0;
  const recorder=createCloudRecorder({dataDir,identity:()=>'one',login:async()=>{logins++;return session;},
    now:()=>clock,retryMs:1000,telemetry:async()=>({}),observe:async({update,signal})=>{
      if(++attempts===1)throw Object.assign(new Error('offline'),{code:'history_unavailable'});
      update({status:'listening',watching:[threadId]});await abortable(signal);
    }});
  t.after(()=>recorder.close());
  await recorder.setEnabled(true);await delay(1);
  assert.equal(recorder.status().status,'reconnecting');
  recorder.start();assert.equal(attempts,1);
  clock+=1001;recorder.start();await delay(1);
  assert.equal(logins,2);assert.equal(recorder.status().status,'listening');
});

test('a missed turn transition revalidates the next subscription and the server start time',async()=>{
  const ctrl=new AbortController(),events=[];
  const thread={id:threadId,status:{type:'active'}};
  let round=0,clock=1700000000000;
  const history=async(_,run,{notify})=>run(async method=>{
    if(method==='thread/list')return {data:[thread]};
    if(method==='thread/read')return {thread};
    if(method==='thread/turns/list')return {data:[{id:uuid(round+2),status:'inProgress',startedAt:clock/1000}]};
    if(method==='thread/unsubscribe')return {};
    if(method==='thread/resume'){
      notify('thread/tokenUsage/updated',{...params,turnId:uuid(round+2)});
      return {thread,resumeKind:'warm',model,modelProvider:'openai'};
    }
    throw Error();
  },ctrl.signal);
  await watchActive({session,signal:ctrl.signal,now:()=>clock,pollMs:1,history,sample:e=>events.push(e),update:()=>{
    clock+=20000;if(++round===2)ctrl.abort();
  }});
  assert.deepEqual(events.map(e=>[e.turnId,e.turnStartedAt]),[[uuid(2),1700000000000],[uuid(3),1700000020000]]);
});

test('read-only side panel binds origin, task, private key, account and expiry',async t=>{
  const {createCloudSide}=await import('../src/cloud-side.mjs');
  let account='a',clock=0;
  const side=createCloudSide({identity:()=>account,now:()=>clock,html:'<title>Gauge</title>',
    snapshot:async id=>({data:{threadId:id,threads:{[threadId]:{requestCount:3},other:{requestCount:8}},turns:{}}}),
    history:async id=>({status:'available',threadId:id,title:'fixture',turns:[]})});
  t.after(()=>side.close());
  const url=new URL(await side.open(threadId)), origin=url.origin;
  const read=(path,site=origin,key=url.hash.slice(1))=>fetch(origin+path,{method:'POST',headers:{origin:site,authorization:'Bearer '+key}});
  assert.equal((await read('/counts','https://example.com')).status,403);
  assert.equal((await read('/counts',origin,'no')).status,403);
  assert.equal((await read('/mcp')).status,403);
  assert.deepEqual((await (await read('/counts')).json()).data.threads,{task:{requestCount:3}});
  assert.equal((await (await read('/turns')).json()).title,'fixture');
  account='b';assert.equal((await read('/counts')).status,403);
  account='a';clock=1800001;assert.equal((await read('/turns')).status,403);
});
