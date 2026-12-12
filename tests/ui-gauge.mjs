// Exercise the real panel with intentionally synthetic usage; never capture login data.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join,resolve } from 'node:path';
import { buildFixture } from './ui-fixture.mjs';
import { data as account } from './ui-rework-fixture.mjs';

const {chromium}=await import(pathToFileURL(process.env.TOKENLENS_PLAYWRIGHT_MODULE).href);
const outputDir=resolve(process.env.TOKENLENS_UI_OUTPUT_DIR||'output/playwright/gauge');
const url=pathToFileURL(await buildFixture({outputDir,overrides:account})).href;
const browser=await chromium.launch({headless:true,executablePath:process.env.TOKENLENS_TEST_BROWSER});
const page=await browser.newPage({viewport:{width:410,height:910},deviceScaleFactor:2,timezoneId:'America/Los_Angeles',reducedMotion:'reduce'});
page.setDefaultTimeout(5500);
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
const shot=async name=>page.screenshot({path:join(outputDir,name+'.png'),animations:'disabled'});
const click=id=>page.locator('#'+id).click();
const content=id=>page.locator('#'+id).textContent();
const fit=async(label,width)=>{
  const {scroll,inner,bad}=await page.evaluate(()=>({
    scroll:document.documentElement.scrollWidth,inner:innerWidth,
    bad:[...document.querySelectorAll('.part,.actions,.detail-toolbar,.tabs,.segments,.price-head,.metric-grid,.performance-stats,.cloud-table,.turn')]
      .filter(el=>el.getClientRects().length&&el.scrollWidth>el.clientWidth+1).map(el=>el.className),
  }));
  assert.ok(scroll<=inner,label+' '+width+' overflow '+scroll);
  assert.deepEqual(bad,[],label+' '+width+' overfull controls: '+bad.join(','));
};
const sizes=[280,320,360,390,410,600,760,1000];
const check=async label=>{for(const width of sizes){
  await page.setViewportSize({width,height:910});await fit(label,width);
}};
const viewport=async(width=410,height=910)=>{await page.setViewportSize({width,height});await page.evaluate(()=>scrollTo(0,0));};

try {
  await page.goto(url);
  await page.evaluate(()=>{
    const model='gpt-6.3-astra',now=Date.parse('2026-12-11T23:28:36Z');
    const create=(i,input,cacheRead,cacheWrite,output,requests)=>{
      const cached=cacheRead+cacheWrite, totalTokens=input+cached+output;
      const costParts={input:input*8/1e6,cached_input:cacheRead*.4/1e6,cache_write:cacheWrite*10/1e6,output:output*40/1e6};
      const amount=Object.values(costParts).reduce((s,v)=>s+v,0);
      return {id:'g'+i,title:'第 '+i+' 轮',input,cached,cacheRead,cacheWrite,output,totalTokens,knownUsd:amount,amount,costComplete:true,
        model,status:'completed',serviceTiers:['standard'],requestCount:requests,reasoning:Math.floor(output*.56),costParts,
        usd:[costParts.input,costParts.cached_input+costParts.cache_write,costParts.output],performance:{tokensPerSecond:68.4,firstTokenSource:'codex',firstTokenMs:1260},
        rateCards:[{requests,model,context:'short',tier:'standard',longContextThreshold:272000,rates:{input:8,cached_input:.4,cache_write:10,output:40}}]};
    };
    const turns=[.34,.65,.27,.87,1.42,.76,.56,.89,.39,1.24,.69,1].map((f,i)=>
      create(i+1,Math.round(12500*f),Math.round(169980*f*f),Math.round(3460*f),Math.round(4352*f),Math.ceil(6*f)));
    const total=create(0,...['input','cacheRead','cacheWrite','output','requestCount'].map(key=>turns.reduce((sum,t)=>sum+t[key],0)));
    total.id='total';total.title='对话累计';
    window.testUsage={live:true,threadId:'ui-test',title:'图像导出与渲染性能优化',turns,total,currentTurnId:'g12',observedAt:now,pricing:{verified_at:'2026-12-11'},warnings:[]};
    window.testReceive({_meta:{usage:window.testUsage}});
    const selected='cloud-task', first={...turns[10],id:'earlier',observedAt:now-210000,firstObservedAt:now-230000,partial:true},
      last={...turns[11],id:'latest',observedAt:now,firstObservedAt:now-50000,estimatedTierRequests:3};
    const summary={...total,amount:first.amount+last.amount,totalTokens:first.totalTokens+last.totalTokens,requestCount:first.requestCount+last.requestCount,
      capturedTurns:2,reportedTokens:first.totalTokens+last.totalTokens+100000,unassignedTokens:100000,estimatedTierRequests:3,partial:true,observedAt:now};
    window.cloudList={status:'available',session:'A',threads:[{id:selected,title:'索引服务 · 回归测试',active:true}]};
    window.cloudRecording={enabled:true,session:'A',status:'listening',watching:[selected],
      data:{threadId:selected,threads:{[selected]:summary},turns:{latest:last,earlier:first},verifiedAt:'2026-12-11'}};
    window.cloudTurns={status:'available',session:'A',threadId:selected,title:'索引服务 · 回归测试',billingStatus:'billing_access_unavailable',
      turns:[{id:'latest',startedAt:(now-50000)/1000,status:'inProgress',usdMicros:null},{id:'earlier',startedAt:(now-230000)/1000,status:'completed',usdMicros:null}]};
  });
  assert.equal(await content('amount'),'$0.3767');
  assert.match(await content('breakdown'),/169,980 tokens/);
  assert.match(await content('breakdown'),/3,460 tokens/);
  assert.equal(await page.locator('#breakdown .part').count(),4);
  await check('turn');await viewport(410,900);
  await shot('round-usage');
  await page.locator('#pricingDetails summary').click();
  assert.match(await content('pricingFacts'),/单次请求输入超过 272,000 tokens/);
  assert.match(await content('rateCards'),/每百万 tokens.*未缓存输入 \$8.*缓存读取 \$0.4.*缓存写入 \$10.*输出 \$40/);
  await page.locator('#pricingDetails summary').click();
  await page.emulateMedia({colorScheme:'dark'});
  await viewport(1000,860);await shot('round-wide-dark');
  await click('overviewTab');
  const before=await page.locator('#chart .column i').first().evaluate(e=>e.style.height);
  await click('chartTokens');
  const after=await page.locator('#chart .column i').first().evaluate(e=>e.style.height);
  assert.notEqual(before,after);await click('chartCost');
  await check('trend');await viewport();await shot('trend-dark');
  await page.locator('#chart .column').nth(2).focus();await page.keyboard.press('Enter');
  assert.match(await content('scope'),/第 3 轮/);
  await click('totalTab');await check('total');
  await click('accountTab');await page.locator('#accountRows tr').first().waitFor();
  await check('account');await viewport();
  await page.locator('#accountRows tr').first().click();await click('openAccountThread');
  await page.locator('#backToCurrent').waitFor();
  await click('backToCurrent');
  await page.waitForFunction(()=>document.getElementById('backToCurrent').hidden);
  await page.waitForFunction(()=>document.getElementById('model').textContent.includes('6.3'));
  await click('cloudTab');
  await page.locator('#cloudThread option[value=cloud-task]').waitFor({state:'attached'});
  await page.locator('#cloudThread').selectOption('cloud-task');
  await page.locator('#cloudSelected').waitFor();
  assert.match(await content('cloudCoverage'),/100,000/);
  assert.match(await content('cloudSelectedAmount'),/≈ \$0.3767/);
  assert.equal(await content('cloudCaptured'),(await page.evaluate(()=>window.cloudRecording.data.threads['cloud-task'].totalTokens)).toLocaleString('en-US'));
  assert.match(await content('cloudBillingStatus'),/当前账号无法读取/);
  assert.equal(await page.locator('#cloudTurnRows tr').count(),2);
  assert.match(await content('cloudTurnRows'),/不可读/);
  assert.match(await content('cloudTurnRows'),/≥ /);
  await check('cloud');await viewport(410,1150);await shot('cloud-dark');
  await page.evaluate(()=>{
    window.cloudList.nextCursor='page2';
    window.cloudOlder={session:'A',status:'available',threads:[{id:'older-task',title:'较早的云端任务'}]};
  });
  await click('refresh');await click('cloudMoreThreads');
  await page.locator('#cloudThread option[value=older-task]').waitFor({state:'attached'});
  await page.evaluate(()=>{window.cloudList.threads[0].title='已刷新';});
  await click('refresh');
  await page.locator('#cloudThread option[value=cloud-task]').filter({hasText:'已刷新'}).waitFor({state:'attached'});
  assert.equal(await page.locator('#cloudThread option[value=older-task]').count(),1);
  assert.equal(await page.locator('#cloudMoreThreads').isHidden(),true);
  await page.locator('#cloudTurnRows [data-id=earlier] .row-action').focus();await page.keyboard.press('Enter');
  assert.match(await content('cloudSelectedMeta'),/部分记录/);
  await page.locator('#cloudEnabled').uncheck();
  await page.locator('#cloudRecordingStatus').filter({hasText:'已关闭'}).waitFor();
  assert.equal(await page.locator('#cloudTurnRows tr').count(),2);
  await page.locator('#cloudEnabled').check();
  await page.locator('#cloudRecordingStatus').filter({hasText:'正在记录'}).waitFor();
  await page.evaluate(()=>{window.cloudRecording={status:'off',enabled:false,session:'B',data:{threads:{},turns:{}}};window.cloudList={session:'B',status:'available',threads:[]};});
  await click('refresh');
  await page.locator('#cloudTurnDetails').waitFor({state:'hidden'});
  assert.equal(await page.locator('#cloudTurnRows tr').count(),0);
  assert.equal(await page.locator('#cloudThread option[value=older-task]').count(),0);
  assert.equal(await page.locator('#cloudRollup').isHidden(),true);
  await click('budgetTab');await viewport();
  await page.emulateMedia({colorScheme:'light'});
  await page.locator('#budgetEnabled').check();await page.locator('#budgetValue').fill('20');
  assert.equal(await content('budgetState'),'待保存');
  await page.locator('#budgetValue').blur();
  await viewport(410,682);
  await shot('budget-setup');
  await click('budgetSave');await page.locator('#budgetSummary').waitFor();
  assert.equal(await content('budgetPercent'),'25.0%');
  await viewport(410,825);await shot('conversation-budget');await check('budget');
  await page.evaluate(()=>window.testReceive({_meta:{budget:{
    ...window.fixture.budget,costComplete:false,remainingUsd:null,remainingKnownUsd:15
  }}}));
  assert.equal(await content('budgetRemaining'),'≤ $15.0000');
  assert.equal(await content('budgetSpent'),'≥ $5.0000');
  await click('accountTab');
  await page.waitForFunction(()=>!document.getElementById('accountRefresh').disabled);
  await page.evaluate(()=>{
    const sample=window.fixture.accountUsage.conversations[0];
    const conversations=Array.from({length:1952},(_,i)=>({...sample,threadId:'account-'+i,
      title:'用量样本 '+i, updatedAt:1700000000000-i}));
    window.testReceive({_meta:{accountUsage:{...window.fixture.accountUsage,threadCount:conversations.length,conversations}}});
  });
  assert.equal(await page.locator('#accountRows tr').count(),80);
  await page.locator('#accountSearch').fill('样本 1951');
  assert.equal(await page.locator('#accountRows tr').count(),1);
  assert.match(await content('accountRows'),/样本 1951/);
  await page.locator('#accountSearch').fill('');
  await page.locator('#accountTableScroll').evaluate(el=>el.scrollTop=el.scrollHeight);
  await page.locator('#accountRows tr').nth(159).waitFor({state:'attached'});
  await page.locator('#accountRows tr').nth(158).click();
  assert.match(await content('inspectorTitle'),/样本 158/);
  await page.locator('#accountSearch').fill('样本 1950');
  assert.ok(await page.locator('#accountInspector').isHidden());
  await click('conversationTab');
  await page.evaluate(()=>window.testHost({theme:'dark',styles:{variables:{'--color-background-primary':'#151515','--color-text-primary':'#fafafa'}},safeAreaInsets:{top:24,left:28,bottom:15,right:23},displayMode:'fullscreen'}));
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(21, 21, 21)');
  assert.equal(await page.locator('.app').evaluate(el=>getComputedStyle(el).paddingTop),'24px');
  assert.equal(await page.locator('#expand').getAttribute('aria-pressed'),'true');
  assert.equal(await page.evaluate(()=>window.sentMessages.length),0);
  assert.deepEqual(errors,[]);
  console.log('PASS: Gauge rates, charts, host theme, safe areas, 8 widths, Cloud recording, gaps, account switch, 1952-row search, live binding, and partial budget bounds.');
} finally {await browser.close();}
