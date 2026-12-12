// Isolated synthetic telemetry. This file is never imported by production UI.
import fs from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
export async function buildFixture({outputDir='output/playwright',overrides={}}={}){
const turns=Array.from({length:63},(_,i)=>({id:'t'+(i+1),title:'第 '+(i+1)+' 轮',input:(i+1)*100,cached:(i+1)*1000,cacheRead:(i+1)*1000,cacheWrite:0,output:(i+1)*10,totalTokens:(i+1)*1110,usd:[(i+1)*.001,(i+1)*.002,(i+1)*.003],amount:(i+1)*.006,costComplete:true,status:'completed',model:'gpt-6.1-sol',reasoning:0}));
const usage={live:true,threadId:'ui-test',accountId:'synthetic-account',title:'合成测试对话',observedAt:Date.now(),currentTurnId:'t63',turns,total:{...turns[62],id:'total',title:'对话累计'},warnings:[]};
const conversations=Array.from({length:24},(_,i)=>({threadId:'chat-'+i,title:i===1?'缓存分析':'合成对话 '+i,accountId:i===2?null:'synthetic-account',project:i%2?'Alpha':'Beta',model:i%2?'gpt-6.1-sol':'gpt-6-astra',archived:i===1,parentThreadId:i===3?'chat-0':null,updatedAt:'2026-10-01T04:'+String(i).padStart(2,'0')+':00Z',amountUsd:i===2?null:(i+1)*.25,costComplete:i!==2,tokens:{input:1000,cacheRead:3000,cacheWrite:i===2?null:10,output:300,reasoning:200,total:4310}}));
const accountUsage={status:'partial',observedAt:'2026-10-01T04:30:00Z',coverage:{localOnly:true,accountStatus:'partial'},summary:{amount:null,knownUsd:75,costComplete:false,input:24000,cacheRead:72000,cacheWrite:null,output:7200,reasoning:4800,totalTokens:null,requestCount:24,unpricedRequests:1},threadCount:24,conversations,sources:{models:[{model:'gpt-6.1-sol',amountUsd:40,costComplete:true},{model:'gpt-6-astra',amountUsd:60,costComplete:true}],tokens:[{label:'未缓存输入',amountUsd:30,costComplete:true},{label:'缓存读取',amountUsd:20,costComplete:true},{label:'缓存写入',amountUsd:10,costComplete:true},{label:'输出（含推理）',amountUsd:40,costComplete:true}],agents:[{label:'主对话',amountUsd:75,costComplete:true},{label:'明确归属子代理',amountUsd:25,costComplete:true}]},projects:[{project:'Alpha',amountUsd:50,costComplete:true},{project:'Beta',amountUsd:50,costComplete:true}],daily:[{day:'2026-09-29',amountUsd:30,costComplete:true},{day:'2026-09-30',amountUsd:40,costComplete:true},{day:'2026-10-01',amountUsd:30,costComplete:true}],warnings:['合成记录 · 本设备覆盖，部分账号归属未知']};
const quota={status:'available',source:'fixture',accountId:'synthetic-account',observedAt:'2026-10-01T04:30:00Z',weekly:{usedPercent:25,period:{startAt:'2026-09-28T09:42:00Z',endAt:'2026-10-05T09:42:00Z'}},estimate:{status:'available',accountId:'synthetic-account',period:{startAt:'2026-09-28T09:42:00Z',endAt:'2026-10-05T09:42:00Z'},observedAt:'2026-10-01T04:30:00Z',observedCycleUsd:100,periodCostUsd:100,costComplete:true,capacityUsd:400,usedFraction:.25,reliability:'limited'},pools:[{id:'another',name:'另一额度池',usedPercent:40}]};
const officialUsage={status:'available',lifetimeTokens:80000000,daily:[{day:'2026-10-01',tokens:11000},{day:'2026-10-02',tokens:0}]};
const harness=`window.testUsage=${JSON.stringify(usage)};window.fixture=${JSON.stringify({accountUsage,quota,officialUsage,budget:{enabled:false},budgetOverview:{status:'available',allocatedUsd:0,enabledCount:0,budgets:[]},...overrides})};
window.calls=[];window.sentMessages=[];window.failTools=[];window.TestApp=class{
constructor(){} async connect(){} async requestDisplayMode({mode}){return {mode};}
async sendMessage(message){window.sentMessages.push(message);}
async callServerTool(request){window.calls.push(request);if(window.failTools.includes(request.name))throw new Error('synthetic failure');const key={get_account_usage:'accountUsage',get_account_quota:'quota',get_conversation_budget:'budget',get_budget_overview:'budgetOverview'}[request.name];
if(request.name==='get_official_usage')return {structuredContent:{officialUsage:request.arguments.thread_id?{status:'available',threadId:request.arguments.thread_id,nativeUsd:null,estimatedUsd:.0123,estimatedCredits:1,groups:[]}:window.fixture.officialUsage}};
if(request.name==='list_cloud_threads')return {_meta:{cloudThreads:(request.arguments?.cursor&&window.cloudOlder)||window.cloudList||{status:'available',threads:[{id:'cloud-task',title:'云端测试'}]}}};
if(request.name==='get_cloud_recording')return {_meta:{cloudRecording:window.cloudRecording||{status:'off',enabled:false,data:{threads:{},turns:{},threadId:request.arguments.thread_id}}}};
if(request.name==='set_cloud_recording'){
  window.cloudRecording={...window.cloudRecording,enabled:request.arguments.enabled,status:request.arguments.enabled?'listening':'off'};
  return {_meta:{cloudRecording:window.cloudRecording}};
}
if(request.name==='get_cloud_turn_costs')return {_meta:{cloudTurns:window.cloudTurns||{status:'available',threadId:'cloud-task',title:'云端测试',billingStatus:window.cloudDenied?'billing_access_unavailable':'available',turns:request.arguments.cursor?[{id:'older',status:'completed',startedAt:1,usdMicros:8600,settledResponses:1}]:[{id:'priced',status:'completed',startedAt:1794613708,usdMicros:window.cloudDenied?null:1250000,settledResponses:3},{id:'unknown',status:'completed',startedAt:null,usdMicros:null}],nextCursor:request.arguments.cursor?null:'earlier'}}};
if(request.name==='get_turn_search')return {_meta:{turnSearch:{threadId:request.arguments.thread_id,turnId:request.arguments.turn_id,phrase:'所选轮用户消息 '+request.arguments.turn_id}}};
if(key){const result=structuredClone(window.fixture[key]);if(key==='accountUsage'){result.range=request.arguments;if(window.paginationSize){const offset=request.arguments.offset||0;result.conversations=result.conversations.slice(offset,offset+window.paginationSize);result.nextOffset=offset+result.conversations.length<result.threadCount?offset+result.conversations.length:null;}}return {structuredContent:{[key]:result}};}
if(request.name==='get_usage'){return {_meta:{usage:{...window.testUsage,threadId:request.arguments.thread_id||window.testUsage.threadId}}};}
if(request.name==='set_conversation_budget'){const args=request.arguments;window.fixture.budget=args.enabled?{enabled:true,threadId:args.thread_id,rootThreadId:args.thread_id,mode:args.mode,percent:args.percent,amountUsd:args.mode==='percentage'?window.fixture.quota.estimate.capacityUsd*args.percent/100:args.amount_usd,spentUsd:5,remainingUsd:args.mode==='percentage'?window.fixture.quota.estimate.capacityUsd*args.percent/100-5:args.amount_usd-5,startAt:'2026-10-01T04:30:00Z',estimate:args.mode==='percentage'?window.fixture.quota.estimate:null,delivery:{status:'pending-model-interaction',hostVerified:false}}:{enabled:false};window.fixture.budgetOverview={status:'available',allocatedUsd:window.fixture.budget.amountUsd||0,enabledCount:args.enabled?1:0,budgets:args.enabled?[window.fixture.budget]:[]};return {structuredContent:{budget:window.fixture.budget}};}
if(request.name==='export_account_usage'){
 if(window.slowExport&&!request.arguments.cursor)return {_meta:{export:{status:'preparing',pending:true,content:'',nextCursor:'continue-export'}}};
 return {structuredContent:{export:{status:'complete',content:'threadId,amountUsd\\nsynthetic,1.25',filename:'synthetic.csv',mimeType:'text/csv'}}};
}
throw new Error('Unexpected tool '+request.name);
}};`;
let js=fs.readFileSync('web/app.js','utf8').replace("import { App } from '@modelcontextprotocol/ext-apps';","const App=window.TestApp;");
js=js.slice(0,js.indexOf('if(window.parent===window)'))+'\nconnected=true;window.testReceive=receive;window.testHost=syncHost;receive({_meta:{usage:window.testUsage}});';
const out=await build({stdin:{contents:js,resolveDir:process.cwd()+'/web'},bundle:true,format:'iife',platform:'browser',write:false});
fs.mkdirSync(outputDir,{recursive:true});
const html=fs.readFileSync('web/index.html','utf8').replace('/* TOKENLENS_APP_STYLES */',fs.readFileSync('web/styles.css','utf8')).replace('/* TOKENLENS_APP_SCRIPT */',()=>harness+'\n'+out.outputFiles[0].text.replaceAll('</script','<\\/script'));
const target=join(outputDir,'ui-account.html');fs.writeFileSync(target,html);return target;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log('Synthetic UI fixture: '+await buildFixture({outputDir:process.env.TOKENLENS_UI_OUTPUT_DIR||'output/playwright'}));
