import manifest from "../plugin/.codex-plugin/plugin.json" with { type: "json" };
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readTelemetry } from './usage-engine.mjs';
import { createIntegration, appResult, requestThread, needsThreadResult, pluginDataDir } from './integration-adapter.mjs';
import { createPanelSnapshot } from './panel-snapshot.mjs';
import { readQuotaSnapshot, estimateWeeklyCapacity } from './quota-service.mjs';
import { createUpdateService } from './update-service.mjs';
import { createReleaseInstaller } from './release-installer.mjs';
import { createOfficialUsageReader } from './official-usage.mjs';
import { readTurnSearch } from './turn-search.mjs';
import { createCloudUsageReader, isCloudId } from './cloud-usage.mjs';
import { createCloudRecorder, recordedCloudView } from './cloud-recorder.mjs';
import { createAccountPages, createIndexer, previewSnapshot } from './account-pages.mjs';
import { createCloudSide } from './cloud-side.mjs';
import { createExportStream } from './export-stream.mjs';

const APP_URI = 'ui://tokenlens/live-v3-'+manifest.version+'.html';
const icon = readFileSync(new URL('./assets/icon.svg', import.meta.url), 'utf8');
const panelSnapshot = createPanelSnapshot({ dataDir: pluginDataDir(), version: 4 });
const exportsStream = createExportStream({identity:panelSnapshot.token});
const readOfficialUsage = createOfficialUsageReader({ identity: panelSnapshot.token });
const cloud = createCloudUsageReader({ identity: panelSnapshot.token, dataDir: pluginDataDir() });
let cloudSession, cloudProfile;
function scopedCloud(value) {
  const profile = panelSnapshot.token();
  if (!cloudSession || cloudProfile !== profile) {
    cloudSession=randomUUID();
    cloudProfile=profile;
  }
  return {...value,session:cloudSession};
}
const recorder = createCloudRecorder({ identity: panelSnapshot.token, dataDir: pluginDataDir(), telemetry: readTelemetry });
const side=createCloudSide({identity:panelSnapshot.token,snapshot:id=>recorder.snapshot(id),
  history:id=>cloud.turns({threadId:id}),html:typeof GAUGE_CLOUD_SIDE==='string'?GAUGE_CLOUD_SIDE:''});
const updateConfig = JSON.parse(readFileSync(new URL('./data/release.json', import.meta.url), 'utf8'));
const updates = createUpdateService({ ...updateConfig, currentVersion:manifest.version, dataDir:pluginDataDir() });
const installer = createReleaseInstaller({...updateConfig,currentVersion:manifest.version,updates});
const indexer = createIndexer({read:()=>readTelemetry('index')});
const integration = createIntegration({readAccount:request=>readTelemetry('account',request),readThread:thread_id=>readTelemetry('thread',{thread_id}),
  readPeriods:periods=>readTelemetry('periods',{periods}),
  readQuota:()=>readQuotaSnapshot(),estimateCapacity:estimateWeeklyCapacity,quotaIdentity:panelSnapshot.token});
const accountPage = createAccountPages({account:integration.account,snapshot:panelSnapshot,onScan:indexer.consider});
const id = z.string().min(1).max(200);
const date = z.union([z.string().min(1).max(64),z.number().finite()]);
const threadSchema = {thread_id:id.optional()};
const accountSchema = {account_id:id.optional(),thread_id:id.optional(),accountId:id.optional(),threadId:id.optional(),startAt:date.optional(),endAt:date.optional(),
  search:z.string().max(500).optional(),model:z.string().max(200).optional(),project:z.string().max(2000).optional(),
  sort:z.string().max(50).optional(),archived:z.boolean().optional(),includeDescendants:z.boolean().optional(),
  limit:z.number().int().min(1).max(1000).optional(),offset:z.number().int().min(0).optional()};
async function scopedResult(args, extra) {
  const selected = requestThread(args,extra);
  if (!selected) return needsThreadResult();
  let usage = await integration.readThread(selected.id);
  if (usage.usageStatus==='waiting' && !usage.scanPending && isCloudId(selected.id) && recorder.status().enabled) {
    try { usage = recordedCloudView(usage,await recorder.snapshot(selected.id)); }
    catch { /* A missing remote store should not break new local conversations. */ }
  }
  return {content:[{type:'text',text:usage.source==='codex-cloud-live'?'Gauge 显示已记录的云端用量和 API 等价估算。':'Gauge 已连接本地用量。金额以 API 等价费用显示。'}],
    structuredContent:{live:true,threadId:usage.threadId,title:usage.title},_meta:{usage,contextSource:selected.source}};
}
function openPanel(args, extra) {
  const selected = requestThread(args,extra);
  return {content:[{type:'text',text:'Gauge 已打开。用量记录出现后自动更新，账号明细可直接查看。'}],
    structuredContent:{panelReady:true,threadId:selected?.id ?? null},
    _meta:{ui:{resourceUri:APP_URI},threadContext:{threadId:selected?.id ?? null,source:selected?.source ?? null},panelSnapshot:previewSnapshot(panelSnapshot.read())}};
}
function createMcpServer() {
  const server = new McpServer({name:'tokenlens',title:'Gauge',version:manifest.version,icons:[{src:`data:image/svg+xml,${encodeURIComponent(icon)}`,mimeType:'image/svg+xml',sizes:['any']}]});
  registerAppResource(server,'tokenlens-ui',APP_URI,{},async()=>({contents:[{uri:APP_URI,mimeType:RESOURCE_MIME_TYPE,
    text:readFileSync(new URL('./assets/tokenlens.html',import.meta.url),'utf8').replace('<script>',()=>'<script>window.tokenlensSnapshot='+JSON.stringify(previewSnapshot(panelSnapshot.read())).replaceAll('<','\\u003c')+';'),
    _meta:{ui:{prefersBorder:false,csp:{connectDomains:[],resourceDomains:[]}},'openai/widgetDescription':'Gauge 逐轮用量、账号与 Cloud 统计面板。预算默认关闭。'}}]}));
  const readOnly = {readOnlyHint:true,destructiveHint:false,openWorldHint:false,idempotentHint:true};
  const appOnly = {ui:{visibility:['app']}};
  const tool = (name,title,description,inputSchema,callback,options={}) => registerAppTool(server,name,{title,description,inputSchema,
    annotations:options.write ? {readOnlyHint:false,destructiveHint:false,openWorldHint:!!options.network,idempotentHint:!!options.idempotent} : {...readOnly,openWorldHint:!!options.network},
    _meta:options.meta || appOnly},callback);
  tool('open_tokenlens','Gauge','Open Gauge, including before usage records exist. Current conversation comes from request metadata; explicit thread_id selects a conversation. API-equivalent costs use recorded request tiers.',threadSchema,
    openPanel,{meta:{ui:{resourceUri:APP_URI,visibility:['model','app']},'openai/ui':{entrypoints:[{type:'global'},{type:'thread'}]},'openai/toolInvocation/invoking':'打开 Gauge','openai/toolInvocation/invoked':'Gauge 已打开'}});
  tool('get_usage','刷新真实用量','Read current or explicitly selected thread and verified descendants; no model invocation.',threadSchema,scopedResult);
  const cursor = z.string().min(1).max(4096).optional();
  // Global launch does not require the local app server to resolve a remote thread.
  tool('open_gauge_cloud','Gauge Cloud','Open the account-scoped Codex Cloud usage panel. No local thread required.',{},
    ()=>({content:[{type:'text',text:'请在云端任务中选择要查看的对话。'}],
      structuredContent:{panelReady:true,cloud:true,threadId:null},
      _meta:{ui:{resourceUri:APP_URI}}}),
    {meta:{ui:{resourceUri:APP_URI,visibility:['model','app']},'openai/ui':{entrypoints:[{type:'global'}]}}});
  tool('list_cloud_threads','Default Cloud 对话','List Codex Default Cloud conversations visible to the signed-in account.',{cursor,archived:z.boolean().optional()},
    async args=>({content:[],_meta:{cloudThreads:scopedCloud(await cloud.list(args))}}),{network:true});
  tool('get_cloud_turn_costs','云端逐轮费用','Read costs by exact conversation and turn IDs from the hosted billing service.',{thread_id:id.refine(isCloudId),cursor},
    async args=>({content:[],_meta:{cloudTurns:scopedCloud(await cloud.turns({threadId:args.thread_id,cursor:args.cursor}))}}),{network:true});
  tool('get_cloud_recording','云端记录状态','Read the current account’s observed Cloud tokens and per-request API equivalents.',
    {thread_id:id.refine(isCloudId).optional(),status_only:z.boolean().optional()}, async args=>{
      try {
        const recording=args.status_only ? recorder.status() : await recorder.snapshot(args.thread_id, true);
        return {content:[],_meta:{cloudRecording:scopedCloud(recording)}};
      } catch { return {content:[],_meta:{cloudRecording:scopedCloud({...recorder.status(),storageIssue:true})}}; }
    },{network:true});
  tool('open_cloud_side','生成单任务只读侧栏','Create a temporary local read-only view of one selected Cloud task.',{thread_id:id.refine(isCloudId)},async args=>{
    if(process.argv.includes('--http'))throw Error('仅限桌面插件');
    return {content:[],_meta:{cloudSide:{url:await side.open(args.thread_id)}}};
  },{write:true});
  tool('set_cloud_recording','开启或停止云端用量记录','Enable or disable counts-only metering of already running Codex Cloud turns for this login. Never starts a turn.',
    {enabled:z.boolean()},async ({enabled})=>{
      try { return {content:[],_meta:{cloudRecording:scopedCloud(await recorder.setEnabled(enabled))}}; }
      catch (error) {
        return {content:[],_meta:{cloudRecording:{...recorder.status(),status:error?.code==='login_required'?'login_required':'recording_failed'}}};
      }
    },{network:true,write:true,idempotent:true});
  tool('get_official_usage','Codex 官方用量','Read Codex official account activity or the billing breakdown available for the given conversation.',{...threadSchema,force:z.boolean().optional()},
    async args => {
      const threadId = args.thread_id === undefined ? undefined : requestThread(args)?.id;
      return appResult('officialUsage',await readOfficialUsage({threadId,force:args.force}),'已读取 Codex 官方用量状态。');
    },{network:true});
  tool('get_turn_search','本轮搜索词','Read a short search phrase for the selected round after a click in the panel.',{thread_id:id,turn_id:id},
    async args => {
      const thread = requestThread(args);
      const phrase = await readTurnSearch({threadId:thread.id,turnId:args.turn_id});
      return {content:[],_meta:{turnSearch:{threadId:thread.id,turnId:args.turn_id,phrase}}};
    });
  tool('get_account_usage','账号明细','Read discoverable local conversations and deduplicated account analytics; current thread is not required.',
    {...accountSchema,panel:z.boolean().optional(),pageToken:z.string().uuid().optional()},
    async ({panel,pageToken,...args})=>{
      if(panel) return {content:[],_meta:{accountUsage:await accountPage({...args,pageToken})}};
      const token=panelSnapshot.token(),startedAt=Date.now(),value=await integration.account(args);
      if(token!==panelSnapshot.token())throw new Error('账号已切换，请刷新。');
      indexer.consider(value.coverage);
      if (!Object.keys(args).some(key=>!['limit','offset'].includes(key)) && (!args.limit || args.limit>=500)) await panelSnapshot.save('accountUsage',value,token,startedAt,args.offset||0);
      return appResult('accountUsage',value);
    });
  tool('get_account_quota','官方额度与周容量','Read official account quota via a local adapter and estimate from same-account current official weekly cycle only.',{accountId:id.optional(),limitId:id.optional()},
    async args=>{
      const token=panelSnapshot.token(),startedAt=Date.now(),value=await integration.quota(args);
      if(token!==panelSnapshot.token())throw new Error('账号已切换，请刷新。');
      if (!Object.keys(args).length) await panelSnapshot.save('quota',value,token,startedAt);
      return appResult('quota',value,'已读取额度状态；周容量是 API 等价估算，不是官方美元余额。');
    });
  const budgetScope = {...threadSchema,accountId:id.optional(),account_id:id.optional()};
  tool('get_conversation_budget','读取对话预算','Read optional soft budget for an explicit conversation identity. Disabled by default; reading does not send context.',budgetScope,(args,extra)=>integration.getBudget(args,extra));
  tool('set_conversation_budget','设置或关闭对话预算','Save a user-selected conversation budget. enabled:true explicitly enables. enabled:false disables future reminders. Percentage fixes amount using current weekly estimate. Saving is not model delivery.',
    {...budgetScope,enabled:z.boolean(),mode:z.enum(['amount','percentage']).optional(),amountUsd:z.number().finite().positive().optional(),amount_usd:z.number().finite().positive().optional(),percent:z.number().finite().positive().max(100).optional(),resetEpoch:z.boolean().optional()},
    (args,extra)=>integration.setBudget(args,extra),{write:true});
  tool('get_budget_context','读取已开启的预算上下文','Read the saved optional budget summary for the explicitly identified conversation. Disabled budgets return no context. Does not wake another turn, stop requests, or change model settings.',budgetScope,
    (args,extra)=>integration.budgetContext(args,extra),{meta:{ui:{visibility:['model','app']}}});
  tool('get_budget_overview','多对话预算总览','Read allocated plans and recorded spending; plans are not deducted from official remaining quota.',{accountId:id.optional(),account_id:id.optional()},
    async args=>appResult('budgetOverview',await integration.overview(args)));
  tool('export_account_usage','导出账号统计','Export local counts and cost analytics without chat bodies or credentials.',{...accountSchema,
    stream:z.boolean().optional(),cursor:z.string().uuid().optional(),format:z.enum(['json','csv']).default('json'),filters:z.object({search:z.string().optional(),model:z.string().optional(),project:z.string().optional(),status:z.string().optional(),sort:z.string().optional()}).optional()},
    async ({stream,cursor,...args})=>{const filters=args.filters || {}; const query={...args,...filters,export:args.format};delete query.filters;
      if(query.status==='archived')query.archived=true;if(query.status==='agents')query.subagent=true;if(query.status==='partial')query.unpricedOnly=true;if(query.status==='unknown')query.unknownAccountOnly=true;delete query.status;
      for(const field of ['model','project','search','sort']) if(!query[field])delete query[field];
      if(stream){
        const {format,...request}=query;
        request.exportFormat=format;
        request.timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
        if(request.account_id)request.accountId=request.account_id;
        if(request.thread_id)request.threadId=request.thread_id;
        delete request.export;
        // Sorting changes the conversations view, never the exported requests.
        delete request.sort;
        return {content:[],_meta:{export:await exportsStream.next(request,cursor)}};
      }
      const value=await integration.account(query);const out=value.export;return appResult('export',{status:value.coverage.status,format:out.format,mimeType:out.mediaType,filename:'gauge-usage.'+out.format,content:typeof out.data==='string'?out.data:JSON.stringify(out.data,null,2),coverage:value.coverage});});
  registerAppTool(server,'get_update_status',{title:'检查 Gauge 新版',description:'Read public release metadata and installation progress. force:true bypasses the six-hour cache. No account or conversation data is sent.',inputSchema:{force:z.boolean().optional()},
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true,idempotentHint:true},_meta:appOnly},
    async args=>({content:[],structuredContent:{updateStatus:{...await updates.check(args),installation:installer.status()}}}));
  registerAppTool(server,'install_update',{title:'安装 Gauge 新版',description:'Install the explicitly selected official Gauge release after a user clicks Update. Verify the archive checksum; preserve local usage and budgets. Never close the client.',inputSchema:{version:z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/)},
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true,idempotentHint:true},_meta:appOnly},
    args=>({content:[],structuredContent:{installation:installer.start(args.version)}}));
  return server;
}

if (process.argv.includes('--http')) {
  const port = Number(process.env.PORT || 49429);
  createServer(async (req,res)=>{
    if (req.url === '/health') {res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true,"live":true}');return;}
    if (req.url !== '/mcp') {res.writeHead(404);res.end('Not found');return;}
    if (req.method !== 'POST') {res.writeHead(405,{Allow:'POST'});res.end();return;}
    const server=createMcpServer(), transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on('close',()=>{void transport.close();void server.close();});
    await server.connect(transport);await transport.handleRequest(req,res);
  }).listen(port,'127.0.0.1',()=>console.error(`Gauge MCP: http://127.0.0.1:${port}/mcp`));
} else {
  await createMcpServer().connect(new StdioServerTransport());
  recorder.start();
  process.stdin.once('end',()=>{ indexer.close(); side.close(); exportsStream.close(); void recorder.close(); });
}
