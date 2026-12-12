import {test} from 'node:test';
import assert from 'node:assert/strict';
import {conversationAmount,costState,pricingReason} from '../web/conversation-cost.js';
import {formatMoney} from '../web/account-model.js';
import {costRows} from '../web/cost-breakdown.js';
const money=n=>'$'+n.toFixed(4);
test('unknown cost is distinct from confirmed zero and partial subtotal',()=>{
  assert.equal(conversationAmount({costComplete:false,usd:[0,0,0],totalTokens:5320698},money),'未计价');
  assert.equal(conversationAmount({costComplete:true,amount:0,usd:[0,0,0]},money),'$0.0000');
  assert.equal(conversationAmount({costComplete:false,usd:[0,.2,0]},money),'≥ $0.2000');
  assert.equal(costState({pending:true,usd:[0,0,0]}),'pending');
  assert.equal(pricingReason('Unknown model: gpt-new'),'缺少模型价格：gpt-new');
  assert.equal(pricingReason('Request timestamp is missing for time-dependent pricing.'),'请求时间缺失，无法确定促销费率');
});
test('tiny charges, unknown splits, estimated rates and gaps remain distinct',()=>{
  const row={costComplete:true,amount:0.0000004,cacheRead:1,cacheWrite:0,input:0,output:0,
    costParts:{input:0,cached_input:.0000004,cache_write:0,output:0}};
  assert.equal(conversationAmount(row,formatMoney),'$0.0000004');
  assert.equal(conversationAmount({...row,partial:true},formatMoney),'≥ $0.0000004');
  for(const flag of ['estimatedTierRequests','defaultWriteTokens'])
    assert.equal(conversationAmount({...row,[flag]:1},formatMoney),'≈ $0.0000004');
  assert.equal(costRows(row)[1].note,'100.0% 命中');
  assert.equal(costRows({...row,cacheWrite:null})[1].note,'');
  assert.equal(costRows({...row,costComplete:false})[0].amount,null);
  assert.equal(formatMoney(null),'—');
  assert.equal(formatMoney(.0000000001),'<$0.00000001');
});
