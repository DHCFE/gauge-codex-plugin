import {formatNumber as count, formatMoney as dollars} from './account-model.js';
import {costState, serviceTierLabel} from './conversation-cost.js';
import {reconcile} from './dom.js';

const fields = [
  ['input','input','未缓存输入'],
  ['cached_input','cacheRead','缓存读取'],
  ['cache_write','cacheWrite','缓存写入'],
  ['output','output','输出'],
];

export function costRows(turn) {
  const state = costState(turn);
  const legacy = turn.usd || [];
  const split = turn.costParts || {input:legacy[0],cached_input:turn.cacheWrite?null:legacy[1],
    cache_write:turn.cacheWrite?null:0,output:legacy[2]};
  const allInput = [turn.input,turn.cacheRead,turn.cacheWrite].every(Number.isFinite)
    ? turn.input+turn.cacheRead+turn.cacheWrite : null;
  return fields.map(([id,field,label]) => {
    const tokens = turn[field];
    const amount = ['complete','partial'].includes(state) && Number.isFinite(split[id]) ? split[id] : null;
    let note='';
    if (field==='cacheRead' && allInput && tokens) note=(tokens*100/allInput).toFixed(1)+'% 命中';
    if (field==='output' && turn.reasoning) note='含推理 '+count(turn.reasoning);
    if (field==='cacheWrite' && turn.extendedWriteTokens) note='12 小时 '+count(turn.extendedWriteTokens);
    return {id,label,tokens,amount,note};
  });
}

export function renderBreakdown(turn,{bar, list, facts, cards, verifiedAt}) {
  const rows = costRows(turn);
  const total = rows.reduce((sum,row)=>sum+(row.amount||0),0);
  bar.hidden = !total;
  bar.setAttribute('aria-label','费用占比 '+rows.filter(r=>r.amount>0).map(r=>r.label+' '+(r.amount/total*100).toFixed(1)+'%').join('，'));
  reconcile(bar,rows,()=>document.createElement('i'),(el,row)=>{
    el.hidden = !(row.amount>0);
    el.style.flexGrow = row.amount / (total || 1);
    el.title=row.label+' · '+dollars(row.amount);
  });
  reconcile(list,rows,()=>{
    const el=document.createElement('div');
    el.className='part';
    el.innerHTML='<i class="dot" aria-hidden="true"></i><div class="part-label"><span></span><small></small></div><span class="part-tokens mono"></span><span class="money mono"></span>';
    return el;
  },(el,row)=>{
    const label=el.children[1];
    label.firstChild.textContent=row.label;
    label.lastChild.textContent=row.note;
    label.lastChild.hidden=!row.note;
    el.children[2].textContent=row.tokens==null?'—':count(row.tokens)+' tokens';
    el.children[3].textContent=costState(turn)==='unpriced'?'未计价':dollars(row.amount);
  });
  const notes=[];
  if(turn.requestCount) notes.push('按请求计价，合计后再四舍五入。');
  const thresholds = [...new Set((turn.rateCards||[]).map(rate=>rate.longContextThreshold).filter(Number.isFinite))];
  if(thresholds.length===1) notes.push('单次请求输入超过 '+count(thresholds[0])+' tokens 时，整次请求适用长上下文费率。');
  if(turn.estimatedTierRequests) notes.push(count(turn.estimatedTierRequests)+' 次请求缺少明确档位，'+
    (turn.source==='codex-cloud-live'?'按 Standard 估算。':'根据同一对话的相邻记录或 Standard 估算。'));
  if(turn.defaultWriteTokens) notes.push(count(turn.defaultWriteTokens)+' 个缓存写入 token 未注明时长，按 30 分钟估算。');
  if(turn.longContextRequests) notes.push(count(turn.longContextRequests)+' 次请求使用长上下文费率。');
  if(turn.partial||costState(turn)==='partial') notes.push('只计算已记录且可计价的请求。');
  notes.push('输出已含推理。金额按 API 价表折算'+(verifiedAt?'（'+String(verifiedAt).slice(0,10)+'）':'')+'，订阅扣费以官方记录为准。');
  facts.textContent=notes.join(' ');
  const rowsForRate=(turn.rateCards||[]).map((rate,index)=>({...rate,id:String(index)}));
  reconcile(cards,rowsForRate,()=>{
    const el=document.createElement('div');el.className='rate-row';
    el.innerHTML='<strong></strong><p></p>';
    return el;
  },(el,rate)=>{
    el.firstChild.textContent=[rate.model,serviceTierLabel(rate.tier),rate.context==='long'&&'长上下文',rate.requests+' 次'].filter(Boolean).join(' · ');
    el.lastChild.textContent='每百万 tokens  ·  '+fields.filter(([key])=>rate.rates?.[key]!=null)
      .map(([key,,label])=>label+(key==='cache_write' && rate.cacheRetention==='12h'?'（12 小时）':'')+' $'+Number(rate.rates[key])).join('　');
  });
}
