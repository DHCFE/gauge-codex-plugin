import manifest from "../plugin/.codex-plugin/plugin.json" with { type: "json" };
import { findCodexExecutable, withCodexAppServer } from './quota-provider.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const version = manifest.version;
const historyUrl = 'wss://codex-cloud-backend.chatgpt.com/';
const estimatesUrl = 'https://chatgpt.com/backend-api/wham/usage/thread-estimates/query';
const allowedMethods = new Set(['initialize', 'thread/list', 'thread/read', 'thread/turns/list']);
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const isCloudId = value => typeof value === 'string' && uuidPattern.test(value);
const problem = code => Object.assign(new Error(code), { code });

export async function readManagedLogin() {
  const executable = await findCodexExecutable();
  if (!executable) throw problem('login_required');
  const auth = await withCodexAppServer({ executable }, call =>
    call('getAuthStatus', { includeToken: true, refreshToken: false }));
  if (auth?.authMethod !== 'chatgpt' || !/^[\w.-]+$/.test(auth.authToken ?? '')) throw problem('login_required');
  // Only the two OpenAI origins below receive this in-memory credential.
  const claims = JSON.parse(Buffer.from(auth.authToken.split('.')[1], 'base64url'));
  const scope = claims['https://api.openai.com/auth'];
  const accountId = scope?.chatgpt_account_id;
  const userId = scope?.chatgpt_user_id ?? claims.sub;
  const ledgerKey = accountId && userId
    ? createHash('sha256').update(JSON.stringify([accountId, userId])).digest('hex')
    : null;
  return { token: auth.authToken, accountId, ledgerKey };
}

// Suppress content-bearing notifications on the metering connection. Other
// notifications are dropped at the transport boundary, before the collector.
const muted = [
  'item/started', 'item/completed', 'rawResponseItem/completed', 'rawResponse/completed',
  'item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated', 'item/mcpToolCall/progress', 'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta', 'turn/diff/updated',
  'turn/plan/updated', 'thread/realtime/outputAudio/delta', 'thread/started',
];
const meterNotifications = new Set(['thread/tokenUsage/updated','thread/status/changed',
  'turn/started', 'turn/completed', 'model/rerouted', 'thread/closed']);

export async function withCloudHistory(login, run, { signal, notify, Socket = WebSocket } = {}) {
  if (signal?.aborted) throw problem('cancelled');
  const ws = new Socket(historyUrl, ['codex-app-server', 'codex-client.gauge', 'openai-bearer.' + login.token]);
  const pending = new Map(), lifetime = new AbortController();
  let counter = 0, failed;
  let resolveOpen, rejectOpen;
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });
  function finish(error) {
    if (failed) return;
    failed = error;
    lifetime.abort();
    rejectOpen(error);
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  }
  const abort = () => finish(problem('cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => finish(problem('history_timeout')), 15_000);
  ws.addEventListener('open', () => { clearTimeout(timeout); resolveOpen(); }, { once: true });
  ws.addEventListener('error', () => finish(problem('history_unavailable')), { once: true });
  ws.addEventListener('close', () => finish(problem('history_unavailable')), { once: true });
  ws.addEventListener('message', ({ data }) => {
    if (failed) return;
    if (typeof data !== 'string' || data.length > 2 * 1024 * 1024) return finish(problem('history_response_limit'));
    let message;
    try { message = JSON.parse(data); } catch { return finish(problem('history_response_invalid')); }
    if (message?.method) {
      if (message.id === undefined && meterNotifications.has(message.method)) {
        try { notify?.(message.method, message.params); } catch { finish(problem('history_response_invalid')); }
      }
      return;
    }
    const waiter = pending.get(message?.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(problem('history_read_failed'));
    else waiter.resolve(message.result);
  });
  function call(method, params) {
    // Only the opt-in listener can rejoin a running thread. No model, config,
    // workspace or input overrides can ever be sent through this transport.
    if (notify && ['thread/resume', 'thread/unsubscribe'].includes(method) && isCloudId(params?.threadId)) {
      params = { threadId: params.threadId, ...(method === 'thread/resume' && { excludeTurns: true }) };
    } else if (!allowedMethods.has(method)) return Promise.reject(problem('history_unavailable'));
    if (failed) return Promise.reject(failed);
    const id = ++counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(problem('history_timeout')), 15_000);
      pending.set(id, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch { finish(problem('history_unavailable')); }
    });
  }
  try {
    await opened;
    await call('initialize', { clientInfo: { name: 'gauge', title: 'Gauge', version },
      capabilities: { experimentalApi: true, ...(notify && { optOutNotificationMethods: muted }) } });
    ws.send(JSON.stringify({ method: 'initialized' }));
    const value = await run(call, lifetime.signal);
    if (failed) throw failed;
    return value;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    finish(problem('cancelled'));
    ws.close();
  }
}

async function getCloudEstimates(login, threadId, turnIds) {
  const response = await fetch(estimatesUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
    headers: {
      authorization: 'Bearer ' + login.token,
      'content-type': 'application/json',
      'x-openai-product-sku': 'codex',
      ...(login.accountId ? { 'chatgpt-account-id': login.accountId } : {}),
    },
    body: JSON.stringify({
      threads: [{ thread_id: threadId, turn_ids: turnIds }],
      include_settled_response_ids: true,
    }),
  });
  if ([401, 403].includes(response.status)) throw problem('billing_access_unavailable');
  if (!response.ok) throw problem('billing_unavailable');
  return response.json();
}

function titleOf(thread) {
  return [thread.name, thread.preview].find(value => typeof value === 'string' && value.trim())?.trim().slice(0, 160) || '云端对话';
}

export function reconcileCloudCosts(threadId, turns, response) {
  const groups = Array.isArray(response?.threads) ? response.threads.filter(group => group?.thread_id === threadId) : [];
  const rows = groups.length === 1 && Array.isArray(groups[0].turns) ? groups[0].turns : [];
  const costs = new Map(), duplicates = new Set();
  for (const row of rows) {
    if (!isCloudId(row?.turn_id)) continue;
    if (costs.has(row.turn_id)) duplicates.add(row.turn_id);
    costs.set(row.turn_id, row);
  }
  return turns.map(turn => {
    const cost = duplicates.has(turn.id) ? null : costs.get(turn.id);
    const micros = cost?.estimated_usage_usd_micros;
    const settlement = cost?.settled_response_ids;
    const settled = Array.isArray(settlement) && settlement.every(id => typeof id === 'string' && id.length > 0);
    const count = settled ? new Set(settlement).size : null;
    const priced = Number.isSafeInteger(micros) && micros >= 0 && count > 0 && ['completed', 'interrupted', 'failed'].includes(turn.status);
    return {
      id: turn.id,
      status: turn.status,
      startedAt: Number.isSafeInteger(turn.startedAt) && turn.startedAt >= 0 && turn.startedAt < 253402300800 ? turn.startedAt : null,
      durationMs: Number.isSafeInteger(turn.durationMs) && turn.durationMs >= 0 ? turn.durationMs : null,
      model: typeof cost?.model === 'string' ? cost.model.slice(0, 120) : null,
      usdMicros: priced ? micros : null,
      settledResponses: count,
      ...(!priced && (groups.length > 1 || costs.has(turn.id)) && {unsettled:true}),
    };
  });
}

// Amounts are stored by workspace, user, thread and turn. History, credentials
// and individual response IDs stay out of the ledger.
async function recordSettledCosts(dataDir, session, threadId, rows) {
  if (!dataDir || !session.ledgerKey) return;
  const dir = join(dataDir, 'cloud-turn-costs', session.ledgerKey, threadId);
  const priced = rows.filter(row => row.usdMicros !== null);
  if (!priced.length) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await Promise.all(priced.map(async row => {
    const file = join(dir, row.id + '.json');
    const temporary = file + '.' + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify({
        ...row, source: 'codex-cloud-turn-estimate', observedAt: Date.now(),
      }), { mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  }));
}

async function recoverSettledCosts(dataDir, session, threadId, rows) {
  if (!dataDir || !session.ledgerKey) return rows;
  const dir = join(dataDir, 'cloud-turn-costs', session.ledgerKey, threadId);
  return Promise.all(rows.map(async row => {
    if (row.usdMicros !== null || row.unsettled || !['completed','interrupted','failed'].includes(row.status)) return row;
    try {
      const stored = JSON.parse(await readFile(join(dir, row.id + '.json'), 'utf8'));
      if (stored?.source !== 'codex-cloud-turn-estimate' || stored.id !== row.id ||
        !Number.isSafeInteger(stored.usdMicros) || stored.usdMicros < 0 ||
        !Number.isSafeInteger(stored.settledResponses) || stored.settledResponses < 1) return row;
      return { ...row, usdMicros: stored.usdMicros, settledResponses: stored.settledResponses, model: stored.model, saved: true };
    } catch { return row; }
  }));
}

export function createCloudUsageReader({ login = readManagedLogin, history = withCloudHistory,
  estimates = getCloudEstimates, identity, dataDir } = {}) {
  async function read(action) {
    const before = identity?.();
    try {
      const session = await login();
      const value = await action(session);
      return before === identity?.() ? value : { status: 'account_changed' };
    } catch (error) {
      if (before !== identity?.()) return { status: 'account_changed' };
      return { status: ['login_required', 'history_timeout'].includes(error?.code) ? error.code : 'history_unavailable' };
    }
  }
  return {
    list({ cursor, archived = false } = {}) {
      return read(session => history(session, async call => {
        const seen = new Set(), unique = new Map();
        let nextCursor = cursor;
        // Some filtered pages contain zero visible tasks and a valid cursor.
        // Skip sparse pages without making a single click unbounded.
        for (let hop=0; hop<3; hop++) {
          seen.add(nextCursor);
          const page = await call('thread/list', { limit:25, cursor:nextCursor, archived, sortKey:'updated_at' });
          if (!Array.isArray(page?.data)) throw problem('history_response_invalid');
          for (const row of page.data) if (isCloudId(row?.id)) unique.set(row.id,row);
          const next = page.nextCursor;
          nextCursor = typeof next === 'string' && next.length>0 && next.length<=4096 && !seen.has(next) ? next : null;
          if (unique.size || !nextCursor) break;
        }
        return {
          status: 'available',
          threads: [...unique.values()].map(row => ({ id: row.id, title: titleOf(row),
            ...(row.status?.type === 'active' && { active: true }),
            ...(typeof row.model === 'string' && { configuredModel: row.model.slice(0, 100) }) })),
          nextCursor,
        };
      }));
    },
    turns({ threadId, cursor }) {
      if (!isCloudId(threadId)) return Promise.resolve({ status: 'history_unavailable' });
      return read(async session => {
        const { title, turns, nextCursor } = await history(session, async call => {
          const [metadata, page] = await Promise.all([
            call('thread/read', { threadId, includeTurns: false }),
            call('thread/turns/list', { threadId, cursor, limit: 25, sortDirection: 'desc', itemsView: 'notLoaded' }),
          ]);
          if (metadata?.thread?.id !== threadId || !Array.isArray(page?.data)) throw problem('history_response_invalid');
          return {
            title: titleOf(metadata.thread),
            turns: [...new Map(page.data.filter(row => isCloudId(row?.id)).map(row => [row.id, row])).values()],
            nextCursor: typeof page.nextCursor === 'string' && page.nextCursor !== cursor && page.nextCursor.length <= 4096 ? page.nextCursor || null : null,
          };
        });
        let response, billingStatus = 'available';
        if (turns.length) {
          try { response = await estimates(session, threadId, [...new Set(turns.map(turn => turn.id))]); }
          catch (error) { billingStatus = error?.code === 'billing_access_unavailable' ? error.code : 'billing_unavailable'; }
        }
        let rows = reconcileCloudCosts(threadId, turns, response);
        if (billingStatus === 'available' && rows.length && !rows.some(row => row.usdMicros !== null)) billingStatus = 'not_reported';
        let saved = null;
        if (billingStatus === 'available') {
          try { await recordSettledCosts(dataDir, session, threadId, rows); saved = !!(dataDir && session.ledgerKey); }
          catch { saved = false; }
        }
        if (billingStatus !== 'billing_access_unavailable') {
          rows = await recoverSettledCosts(dataDir, session, threadId, rows);
        }
        return { status: 'available', billingStatus, saved, threadId, title, turns: rows, nextCursor };
      });
    },
  };
}
