import { findCodexExecutable, withCodexAppServer } from './quota-provider.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const decimal = value => {
  const micros = count(value);
  return micros === null ? null : micros / 1_000_000;
};
const label = value => typeof value === 'string' ? value.slice(0, 120) : null;

export function normalizeOfficialUsage(response, threadId) {
  if (threadId) {
    const usage = response?.threadUsage;
    if (usage?.threadId !== threadId) return { status: 'not_reported' };
    return {
      status: 'available',
      threadId,
      nativeUsd: decimal(usage.nativeUsageUsdMicros),
      estimatedUsd: decimal(usage.estimatedUsageUsdMicros),
      estimatedCredits: decimal(usage.estimatedUsageCreditsMicros),
      groups: (Array.isArray(usage.groups) ? usage.groups : []).map(group => ({
        model: label(group?.model),
        speed: label(group?.speed),
        reasoningEffort: label(group?.reasoningEffort),
        inputTokens: count(group?.inputTokens),
        cachedInputTokens: count(group?.cachedInputTokens),
        outputTokens: count(group?.outputTokens),
        totalTokens: count(group?.totalTokens),
        estimatedCredits: decimal(group?.estimatedUsageCreditsMicros),
      })),
    };
  }
  const lifetimeTokens = count(response?.summary?.lifetimeTokens);
  const daily = new Map();
  for (const row of Array.isArray(response?.dailyUsageBuckets) ? response.dailyUsageBuckets : []) {
    const day = row?.startDate;
    const tokens = count(row?.tokens);
    if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && tokens !== null) daily.set(day, tokens);
  }
  return {
    status: lifetimeTokens !== null || daily.size ? 'available' : 'not_reported',
    lifetimeTokens,
    daily: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([day, tokens]) => ({ day, tokens })),
  };
}

export function createOfficialUsageReader({ identity, discover = findCodexExecutable, connect = withCodexAppServer, now = Date.now } = {}) {
  let accountToken, cache = new Map();
  return async function readOfficialUsage({ threadId, force = false } = {}) {
    const token = identity?.();
    if (token !== accountToken || !token) { accountToken = token; cache = new Map(); }
    const entries = cache;
    const key = threadId ?? '';
    const existing = entries.get(key);
    if (existing?.pending || (!force && existing && existing.expiresAt > now())) return existing.result;
    if (entries.size >= 32) entries.delete(entries.keys().next().value);
    const entry = { pending: true };
    entry.result = (async () => {
      try {
        const executable = await discover();
        if (!executable) return { status: 'unavailable' };
        const response = await connect({ executable }, async call => {
          const auth = await call('account/read', { refreshToken: false });
          if (auth?.account?.type !== 'chatgpt') return null;
          return call('account/usage/read', threadId ? { threadId } : {});
        });
        if (!response || token !== identity?.()) return { status: 'unavailable' };
        return normalizeOfficialUsage(response, threadId);
      } catch {
        return { status: 'unavailable' };
      }
    })();
    entries.set(key, entry);
    const value = await entry.result;
    entry.pending = false;
    entry.expiresAt = now() + (value.status === 'unavailable' ? 15_000 : 60_000);
    return value;
  };
}
