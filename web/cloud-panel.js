import { $, put, reconcile } from './dom.js';
import { formatNumber as num, formatMoney as money } from './account-model.js';
import { conversationAmount, costValue, serviceTierLabel } from './conversation-cost.js';
import { renderBreakdown } from './cost-breakdown.js';

const messages = {
  login_required:'请先在 Codex 登录 ChatGPT 账号。',
  account_changed:'账号已切换，正在重新读取。',
  history_unavailable:'暂时无法读取云端任务，请刷新重试。',
  history_timeout:'云端任务读取超时，请刷新重试。',
  billing_access_unavailable:'当前账号无法读取云端逐轮结算。',
  billing_unavailable:'官方估算暂不可用，稍后将自动重试。',
  not_reported:'官方暂未返回这些轮次的结算金额。',
  off:'记录已关闭',
  connecting:'正在连接 Codex Cloud…',
  reconnecting:'连接中断，正在重连…',
  recording_failed:'未能更改记录设置，请重试。',
  limited:'部分运行中的任务暂未连接',
};
const date = ms => Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN',{
  month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
}) : '时间未知';
const official = micros => Number.isSafeInteger(micros) ? '$'+(micros/1e6).toLocaleString('en-US',{
  minimumFractionDigits:4,maximumFractionDigits:6,
}) : '暂无结算';
const invalidLogin = status => ['account_changed','login_required'].includes(status);
const recordingTitle = id => '本机已记录 · '+id.slice(0,8);
const unique = items => [...new Map(items.map(row=>[row.id,row])).values()];

export function createCloudPanel(callTool, hostThread=()=>null) {
  let threads=[], turns=[], selected='', chosen='', recording, saved={}, captured={}, session;
  let threadCursor, turnCursor, listVersion=0, turnVersion=0, sampleVersion=0;
  let lastList=0, lastTurns=0, lastSample=0, recordingBusy=false, loadingList=false, loadingTurns=false, changing=false;
  let denied=false, manual=false, expanded=false, verifiedAt=null;

  async function read(name,args,key) {
    try {
      const r=await callTool({name,arguments:args});
      return r?._meta?.[key] ?? {status:'history_unavailable'};
    } catch { return {status:'history_unavailable'}; }
  }

  function clearLink(){
    $('sideHelp').hidden=true;
    $('sideAddress').value='';
    $('sideAddress').hidden=true;
    $('sideLink').disabled=false;
  }
  $('sideLink').onclick=async()=>{
    const id=selected, revision=listVersion;
    if(!id)return;
    clearLink();
    $('sideLink').disabled=true;
    const result=await read('open_cloud_side',{thread_id:id},'cloudSide');
    $('sideLink').disabled=false;
    if(selected!==id||revision!==listVersion)return;
    $('sideHelp').hidden=false;
    if(!/^http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]{64})$/.test(result.url)){
      put('sideHint','侧栏暂时不可用，请重开客户端后重试。');return;
    }
    const hint='在云端对话右侧点「+」打开浏览器，粘贴此地址。链接仅供本机查看本任务，请勿分享。Gauge 服务退出或闲置 30 分钟后失效。';
    put('sideHint',hint);
    try{
      await navigator.clipboard.writeText(result.url);
      if(selected===id)put('sideHint','地址已复制。'+hint);
    }catch{
      if(selected!==id)return;
      $('sideAddress').hidden=false;
      $('sideAddress').value=result.url;
      $('sideAddress').select();
      put('sideHint','按 ⌘C 复制地址。'+hint);
    }
  };
  function clearAccount() {
    clearLink();
    listVersion++;turnVersion++;sampleVersion++;
    loadingList=loadingTurns=recordingBusy=false;
    turns=[];threads=[];saved={};captured={};selected=chosen='';
    threadCursor=turnCursor=null;recording=undefined;lastList=lastTurns=lastSample=0;
    manual=false;denied=false;expanded=false;verifiedAt=null;
    put('cloudTaskTitle','');put('cloudBillingStatus','');put('cloudListStatus','');
    renderThreads();renderRecording();renderTurns();
  }
  function valid(result) {
    const changed=result.session && session && session!==result.session;
    if(result.session)session=result.session;
    if(!changed&&!invalidLogin(result.status))return true;
    clearAccount();
    const status=changed?'account_changed':result.status;
    put('cloudRecordingStatus',messages[status]);
    put('cloudListStatus',messages[status]);
    $('cloudEnabled').disabled=status==='login_required';
    if(status==='account_changed') lastList=0;
    else lastList=lastSample=Date.now();
    return false;
  }
  function renderThreads() {
    const extras=$('cloudArchived').checked?[]:Object.keys(saved)
      .filter(id=>!threads.some(t=>t.id===id))
      .map(id=>({id,title:recordingTitle(id)}));
    const options=unique([{id:'',title:'选择任务'},...threads,...extras]);
    reconcile($('cloudThread'),options,()=>document.createElement('option'),(el,thread)=>{
      el.value=thread.id;
      const watching=recording?.watching?.includes(thread.id);
      const prefix=watching?'记录中 · ':thread.active?'运行中 · ':'';
      el.textContent=prefix+thread.title;
    });
    $('cloudThread').value=selected;
    $('cloudMoreThreads').hidden=!threadCursor;
  }
  function renderRecording() {
    const {enabled=false, watching=[], status,storageIssue}=recording||{};
    $('cloudEnabled').disabled=changing || !recording || status==='login_required';
    $('cloudEnabled').checked=enabled;
    $('cloudIndicator').dataset.active=String(enabled&&(status==='listening'||(status==='limited'&&watching.length)));
    let line=status==='listening'?(watching.length?'正在记录 '+watching.length+' 个任务':'记录已开启，等待运行中的任务'):messages[status];
    if(status==='limited'&&watching.length)line='正在记录 '+watching.length+' 个任务，部分任务暂未连接';
    $('cloudRecordingStatus').title=recording?.discoveryCapped?'每分钟最多检查最近更新的 6 页任务，每页最多 25 个。':'';
    if(storageIssue)line='本机记录暂不可用，请检查可用空间并刷新。';
    put('cloudRecordingStatus',changing?'正在更改设置…':line||'正在读取记录状态…');
    const summaries=Object.values(saved);
    $('cloudRollup').hidden=summaries.length===0;
    const known=summaries.filter(row=>costValue(row)!==null);
    const amount=known.reduce((sum,row)=>sum+costValue(row),0);
    const estimate=known.some(r=>r.estimatedTierRequests||r.defaultWriteTokens);
    const partial=known.length<summaries.length||known.some(row=>!row.costComplete||row.partial);
    put('cloudAllCost',!known.length?'—':(estimate?'≈ ':partial?'≥ ':'')+money(amount));
    put('cloudAllCount',summaries.length+' 个任务 · tokens');
    put('cloudAllTokens',num(summaries.reduce((sum,row)=>sum+row.totalTokens,0)));
  }
  function renderTurns() {
    $('cloudTurnDetails').hidden=!selected;
    $('cloudMoreTurns').hidden=!turnCursor;
    const summary=saved[selected];
    $('cloudSummary').hidden=!summary;
    put('cloudAmount',summary?conversationAmount(summary,money):'—');
    put('cloudCaptured',num(summary?.totalTokens));
    put('cloudReported',num(summary?.reportedTokens));
    const notes=[];
    if(summary){
      notes.push('已记录 '+num(summary.capturedTurns)+' 轮，共 '+num(summary.requestCount)+' 次请求。');
      if(summary.unassignedTokens)notes.push('累计量中有 '+num(summary.unassignedTokens)+' 个 tokens 没有逐轮明细，未折算。');
      else if(summary.partial)notes.push('部分请求记录不完整。');
      if(summary.estimatedTierRequests)notes.push(num(summary.estimatedTierRequests)+' 次请求按 Standard 估算。');
      if(summary.defaultWriteTokens)notes.push('未注明时长的缓存写入按 30 分钟估算。');
      if(summary.observedAt)$('cloudReported').title='最后更新于 '+date(summary.observedAt);
    } else if(selected)notes.push('尚未捕获此任务的用量。官方估算单独列出。');
    if(summary?.counterResets)notes.push('累计计数重置过，最近上报值只涵盖当前计数周期。');
    const missing=turns.filter(t=>!captured[t.id]).length;
    if(missing)notes.push('已加载的轮次中有 '+missing+' 轮未收到请求明细。');
    put('cloudCoverage',notes.join(''));
    const list=[...turns];
    const visible=new Set(list.map(turn=>turn.id));
    const extra=Object.entries(captured).filter(([id])=>!visible.has(id))
      .map(([id,row])=>({id,observed:row.firstObservedAt,recordedOnly:true}));
    list.push(...extra);
    const time=turn=>turn.startedAt!=null?turn.startedAt*1000:turn.observed;
    if(extra.length)list.sort((a,b)=>(time(b)||0)-(time(a)||0));
    if(!captured[chosen])chosen=list.find(t=>captured[t.id])?.id||'';
    const row=captured[chosen];
    $('cloudSelected').hidden=!row;
    if(row){
      put('cloudSelectedTitle','所选轮次 · '+num(row.requestCount)+' 次请求');
      put('cloudSelectedAmount',conversationAmount(row,money));
      put('cloudSelectedMeta',[row.model,row.serviceTiers?.map(serviceTierLabel).join(' / '),
        num(row.totalTokens)+' tokens',row.partial&&'部分记录'].filter(Boolean).join(' · '));
      renderBreakdown(row,{bar:$('cloudCostBar'),list:$('cloudBreakdown'),facts:$('cloudFacts'),cards:$('cloudCards'),verifiedAt});
    } else {
      ['cloudSelectedTitle','cloudSelectedAmount','cloudSelectedMeta','cloudCostBar','cloudBreakdown','cloudFacts','cloudCards'].forEach(id=>$(id).replaceChildren());
    }
    reconcile($('cloudTurnRows'),list,()=>{
      const el=document.createElement('tr');
      el.innerHTML='<td><button type="button" class="row-action"></button><small></small></td><td></td><td><span></span><small></small></td>';
      el.onclick=()=>{if(captured[el.dataset.id]){chosen=el.dataset.id;renderTurns();}};
      el.onkeydown=e=>{if(e.target===el&&captured[el.dataset.id]&&['Enter',' '].includes(e.key)){e.preventDefault();el.click();}};
      return el;
    },(el,turn)=>{
      const observed=captured[turn.id], priced=Number.isSafeInteger(turn.usdMicros)&&!denied;
      el.tabIndex=-1;
      const action=el.children[0].firstChild;
      action.disabled=!observed;
      if(observed)action.setAttribute('aria-pressed',String(turn.id===chosen));
      else action.removeAttribute('aria-pressed');
      el.setAttribute('aria-selected',String(turn.id===chosen));
      el.children[0].firstChild.textContent=date(time(turn));
      el.children[0].lastChild.textContent=[turn.recordedOnly?'记录时间':turn.status==='inProgress'&&recording?.watching?.includes(selected)&&turn===turns[0]?'运行中':'',
        observed?num(observed.totalTokens)+' tokens':'未记录'].filter(Boolean).join(' · ');
      el.children[1].textContent=observed?conversationAmount(observed,money):'—';
      el.children[2].firstChild.textContent=priced?official(turn.usdMicros):denied?'不可读':'暂无结算';
      el.children[2].lastChild.textContent=priced?[turn.model,turn.saved?'本机存档':null].filter(Boolean).join(' · '):'';
    });
  }
  async function samples(force=false) {
    if(changing||(!force&&recordingBusy))return;
    const revision=++sampleVersion, id=selected;
    recordingBusy=true;lastSample=Date.now();
    const result=await read('get_cloud_recording',id?{thread_id:id}:{},'cloudRecording');
    if(revision!==sampleVersion)return;
    recordingBusy=false;
    if(!valid(result))return;
    if(result.status==='history_unavailable'){
      put('cloudRecordingStatus','暂时无法读取本机记录，请刷新重试。');
      return;
    }
    recording=result;
    if(result.data && (!id||result.data.threadId===id)){
      verifiedAt=result.data.verifiedAt;
      saved=result.data.threads||{};
      captured=id?result.data.turns||{}:{};
    }
    renderRecording();renderThreads();renderTurns();
    selectHost();
  }
  function selectHost(){
    if(selected||manual||loadingList||$('cloudArchived').checked)return;
    const id=hostThread();
    if(id && (saved[id]||threads.some(t=>t.id===id))) void loadTurns(id);
  }
  async function loadTurns(id,mode='select'){
    const revision=++turnVersion;
    if(mode==='select'){
      clearLink();selected=id;turns=[];turnCursor=null;chosen='';captured={};denied=false;
      put('cloudTaskTitle',threads.find(t=>t.id===id)?.title || (id?recordingTitle(id):''));
      put('cloudBillingStatus','');
      renderThreads();renderTurns();void samples(true);
    }
    if(!id){loadingTurns=false;return;}
    lastTurns=Date.now();loadingTurns=true;
    put('cloudBillingStatus','正在读取逐轮结算…');
    $('cloudMoreTurns').disabled=true;
    const next=await read('get_cloud_turn_costs',{thread_id:id,...(mode==='append'?{cursor:turnCursor}:{})},'cloudTurns');
    if(revision!==turnVersion||!valid(next))return;
    loadingTurns=false;$('cloudMoreTurns').disabled=false;
    if(next.status!=='available'||next.threadId!==selected){
      put('cloudBillingStatus',messages[next.status]||messages.history_unavailable);
      return;
    }
    put('cloudTaskTitle',next.title||$('cloudTaskTitle').textContent);
    if(next.billingStatus==='billing_access_unavailable')denied=true;
    else if(next.billingStatus==='available')denied=false;
    const previous=turns[0]?.id;
    const ids=new Set(next.turns.map(turn=>turn.id));
    const remaining=turns.filter(t=>!ids.has(t.id));
    turns=unique(mode==='append'?[...remaining,...next.turns]:[...next.turns,...remaining]);
    if(denied)turns=turns.map(t=>({...t,usdMicros:null}));
    if(mode!=='refresh'||!previous||!ids.has(previous)||!remaining.length)turnCursor=next.nextCursor;
    put('cloudBillingStatus',messages[next.billingStatus]||(!turns.length?'此任务暂无轮次。':''));
    renderTurns();
  }
  async function loadThreads({append=false,reset=false}={}){
    const revision=++listVersion;
    if(reset){
      void loadTurns('');threads=[];threadCursor=null;expanded=false;renderThreads();
    }
    lastList=Date.now();loadingList=true;
    $('cloudMoreThreads').disabled=true;
    put('cloudListStatus','正在读取云端任务…');
    const next=await read('list_cloud_threads',{archived:$('cloudArchived').checked,...(append?{cursor:threadCursor}:{})},'cloudThreads');
    if(revision!==listVersion||!valid(next))return;
    loadingList=false;$('cloudMoreThreads').disabled=false;
    if(next.status!=='available'){put('cloudListStatus',messages[next.status]||messages.history_unavailable);return;}
    // A periodic first-page refresh must not discard pages the user already opened.
    // Retain the end cursor only while the two lists still overlap in this session.
    const ids=new Set(next.threads.map(t=>t.id));
    const retain=!append&&expanded&&Boolean(next.nextCursor)&&threads.some(t=>ids.has(t.id));
    const older=retain?threads.filter(t=>!ids.has(t.id)):[];
    threads=unique(append?[...threads,...next.threads]:[...next.threads,...older]);
    if(selected&&!threads.some(t=>t.id===selected))threads.unshift({id:selected,title:$('cloudTaskTitle').textContent});
    expanded=append||retain;
    if(!retain)threadCursor=next.nextCursor;
    put('cloudListStatus',threads.length?'':threadCursor?'本页没有可显示的任务，可以继续加载。':'暂无云端任务。');
    renderThreads();selectHost();
  }
  $('cloudEnabled').onchange=async e=>{
    if(changing)return;
    const enabled=e.target.checked;
    changing=true;recordingBusy=false;
    const revision=++sampleVersion;
    renderRecording();
    const next=await read('set_cloud_recording',{enabled},'cloudRecording');
    changing=false;
    if(revision!==sampleVersion||!valid(next))return;
    if(next.enabled!==enabled||next.status==='recording_failed'){
      renderRecording();put('cloudRecordingStatus',messages[next.status]||messages.recording_failed);
      return;
    }
    recording=next;renderRecording();void samples(true);
  };
  $('cloudThread').onchange=e=>{manual=true;void loadTurns(e.target.value);};
  $('cloudArchived').onchange=()=>{manual=true;void loadThreads({reset:true});};
  $('cloudMoreThreads').onclick=()=>void loadThreads({append:true});
  $('cloudMoreTurns').onclick=()=>void loadTurns(selected,'append');
  return {
    activate(){
      if(!loadingList&&Date.now()-lastList>30_000)void loadThreads();
      void samples(true);
    },
    tick(){
      const now=Date.now();
      if(!loadingList&&now-lastList>=60_000)void loadThreads();
      if(selected&&!loadingTurns&&now-lastTurns>=60_000)void loadTurns(selected,'refresh');
      if(now-lastSample>=(recording?.enabled?4000:30_000))void samples();
    },
    refresh(){void loadThreads();void samples(true);if(selected)void loadTurns(selected,'refresh');},
    reset(){clearAccount();session=undefined;},
  };
}
