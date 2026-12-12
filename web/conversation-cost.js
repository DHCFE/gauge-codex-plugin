export const costState = turn => {
  if (!turn || turn.pending) return 'pending';
  if (turn.costComplete && Number.isFinite(turn.amount)) return 'complete';
  return Number.isFinite(turn.knownUsd) || (turn.usd || []).some(value=>Number(value)>0) ? 'partial' : 'unpriced';
};
export const costValue = turn => {
  const state = costState(turn);
  if (state === 'complete') return turn.amount;
  if (state === 'partial') return turn.knownUsd ?? turn.usd.reduce((a,b)=>a+Number(b),0);
  return null;
};
export const conversationAmount = (turn, money) => {
  const state = costState(turn);
  if (state === 'pending') return '等待记录';
  if (state === 'unpriced') return '未计价';
  const prefix = turn.estimatedTierRequests > 0 || turn.defaultWriteTokens > 0 ? '≈ ' : state === 'partial' || turn.partial ? '≥ ' : '';
  return prefix+money(costValue(turn));
};
export const serviceTierLabel = tier => ({standard:'Standard',fast:'Fast',ultrafast:'Ultrafast',flex:'Flex',batch:'Batch'})[tier] || '档位未知';
const pricingMessages = {
  'Request timestamp is missing for time-dependent pricing.':'请求时间缺失，无法确定促销费率',
  'Non-OpenAI provider requires an explicit compatible adapter.':'当前提供方未配置对应的 API 费率。',
  'Missing per-request boundaries.':'缺少单次请求的边界，无法判定上下文费率。',
  'Cache-write count is missing for this model.':'这款模型需要缓存写入量才能计价。',
  'Service tier is unknown for this request.':'请求的速度档位未知。',
  'Pricing tier unavailable for this model.':'该模型没有这个档位的公开费率。',
  'Long-context pricing unavailable for this model/tier.':'当前档位缺少长上下文费率。',
  'A required token rate is unavailable.':'部分 token 类型缺少公开价格。',
  'Cache retention is unsupported.':'无法确定缓存保留时长对应的费率。',
};
export const pricingReason = reason => String(reason).startsWith('Unknown model: ') ? '缺少模型价格：'+reason.slice(15)
  : pricingMessages[reason] || reason;
