import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfficialUsageReader, normalizeOfficialUsage } from '../src/official-usage.mjs';
import { turnSearchText } from '../src/turn-search.mjs';

test('official account totals preserve dates, known zero and source boundaries', () => {
  const usage = normalizeOfficialUsage({ summary: { lifetimeTokens: 100 }, dailyUsageBuckets: [
    { startDate: '2026-11-13', tokens: 0 },
    { startDate: '2026-11-12', tokens: 45 },
    { startDate: 'unknown', tokens: 100 },
    { startDate: '2026-11-11', tokens: null },
  ], threadUsage: { nativeUsageUsdMicros: 5000 } });
  assert.deepEqual(usage, { status: 'available', lifetimeTokens: 100, daily: [
    { day: '2026-11-12', tokens: 45 },
    { day: '2026-11-13', tokens: 0 },
  ] });
});

test('thread costs keep native USD, estimated USD and estimated credits independent', () => {
  const result = { threadUsage: {
    threadId: 'thread', nativeUsageUsdMicros: null, estimatedUsageUsdMicros: 12000,
    estimatedUsageCreditsMicros: 0, groups: [{ model: 'gpt-6.1-sol', speed: 'fast', cachedInputTokens: 6, inputTokens: 8 }],
  } };
  const usage = normalizeOfficialUsage(result, 'thread');
  assert.equal(usage.nativeUsd, null);
  assert.equal(usage.estimatedUsd, 0.012);
  assert.equal(usage.estimatedCredits, 0);
  assert.equal(usage.groups[0].cachedInputTokens, 6);
  assert.deepEqual(normalizeOfficialUsage(result, 'other'), { status: 'not_reported' });
});

test('official reads share in-flight requests and discard responses across an account switch', async () => {
  let account = 'one', callCount = 0, releaseRead;
  const waitForRead = new Promise(resolve => { releaseRead = resolve; });
  const reader = createOfficialUsageReader({
    identity: () => account,
    discover: async () => '/fixture/codex',
    connect: async (_, run) => run(async method => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      const attempt = ++callCount;
      if (attempt === 1) await waitForRead;
      return { summary: { lifetimeTokens: attempt } };
    }),
  });
  const first = reader(), duplicate = reader();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callCount, 1);
  account = 'two';
  assert.equal((await reader()).lifetimeTokens, 2);
  releaseRead();
  assert.equal((await first).status, 'unavailable');
  assert.equal((await duplicate).status, 'unavailable');
  assert.equal((await reader()).lifetimeTokens, 2);
  assert.equal((await reader({ force: true })).lifetimeTokens, 3);
});

test('search phrase is a bounded literal from the selected user turn only', () => {
  const user = (turnId, text) => ({ turnId, item: { type: 'userMessage', content: [{ type: 'text', text }] } });
  const result = turnSearchText([user('other', '其他对话'), user('chosen', '  ' + '中'.repeat(80))], 'chosen');
  assert.equal(result, '中'.repeat(70));
  assert.equal(turnSearchText([user('other', '其他对话')], 'chosen'), null);
  assert.equal(turnSearchText([user('chosen', '<environment_context>\nprivate path\n</environment_context>\n实际问题')], 'chosen'), '实际问题');
});
