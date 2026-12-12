import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, statSync, lstatSync, utimesSync, watch } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isCloudId, readManagedLogin, withCloudHistory } from './cloud-usage.mjs';

const fields = ['inputTokens','cachedInputTokens','cacheWriteInputTokens','outputTokens','reasoningOutputTokens','totalTokens'];
const modelId = value => typeof value === 'string' && /^[a-z0-9_.:-]{1,100}$/i.test(value) ? value : null;
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
const tierOf = value => value == null || value === 'auto' ? null :
  ['standard','default','priority','fast','ultrafast','flex','batch'].includes(value) ? value : 'unsupported';
const safe = value => Number.isSafeInteger(value) && value >= 0;

function counts(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of fields) {
    if (raw[key] === undefined && ['cacheWriteInputTokens', 'reasoningOutputTokens'].includes(key)) continue;
    if (!safe(raw[key])) return null;
    out[key] = raw[key];
  }
  if (out.totalTokens !== out.inputTokens + out.outputTokens ||
      out.cachedInputTokens + (out.cacheWriteInputTokens ?? 0) > out.inputTokens ||
      (out.reasoningOutputTokens ?? 0) > out.outputTokens) return null;
  return out;
}

export function usageEvent(params, binding, at = Date.now()) {
  if (!binding || params?.threadId !== binding.threadId || params.turnId !== binding.turnId ||
      !isCloudId(params.threadId) || !isCloudId(params.turnId)) return null;
  const total = counts(params.tokenUsage?.total), last = counts(params.tokenUsage?.last);
  if (!total || !last?.totalTokens || fields.some(key => (last[key] ?? 0) > (total[key] ?? 0))) return null;
  // Never retain the original notification, user inputs, tools or response IDs.
  return { threadId: params.threadId, turnId: params.turnId, at, total, last,
    ...(Number.isSafeInteger(binding.startedAt) && {turnStartedAt:binding.startedAt*1000}),
    model: modelId(binding.model), tier: tierOf(binding.tier) };
}

// Bind an embedded Cloud panel only to the exact host-provided conversation.
// A local ledger and its cloud mirror must never be added together.
export function recordedCloudView(local, recording) {
  const id = local?.threadId, data = recording?.data;
  if (!isCloudId(id) || local?.usageStatus !== 'waiting' || local?.scanPending ||
      data?.threadId !== id || !data.threads?.[id] || recording?.storageIssue) return local;
  const total = data.threads[id];
  const turns = Object.values(data.turns || {}).filter(row => isCloudId(row?.id))
    .sort((a,b) => a.firstObservedAt-b.firstObservedAt || a.id.localeCompare(b.id))
    .map((row,index)=>({...row,title:'记录 '+(index+1),status:'observed'}));
  if (!turns.length) return local;
  const current = turns.reduce((a,b)=>a.observedAt>b.observedAt?a:b);
  return {...local, source:'codex-cloud-live',usageStatus:'recorded', title:'Codex Cloud',
    observedAt:total.observedAt,total:{...total,id:'total',title:'已记录累计'},turns,
    currentTurnId:current.id,pricing:{verified_at:data.verifiedAt},warnings:[]};
}

export async function watchActive({ session, signal, history = withCloudHistory, sample, update,
  pollMs = 10_000, now = Date.now }) {
  const joined = new Map(), joining = new Map(), closing = new Set();
  let wake, rescan = false, lastFullScan = -Infinity, discoveryCapped = false;
  const discover = () => { rescan=true; wake?.abort(); };
  const notify = (method, params) => {
    if (signal.aborted) return;
    const id = params?.threadId, bound = joined.get(id);
    if (!isCloudId(id)) return;
    const waiting = joining.get(id);
    if (waiting) {
      // The transport can interleave notifications and the warm resume reply.
      // Buffer bounded, validated counters only. Never keep notification bodies.
      if (method === 'thread/tokenUsage/updated') {
        const event = usageEvent(params,waiting,now());
        if (event && waiting.early.length < 32) waiting.early.push(event);
      } else if (method === 'model/rerouted' && params.turnId === waiting.turnId) {
        waiting.model = modelId(params.toModel);
      } else if (method === 'thread/closed' ||
                 (method === 'turn/started' && params.turn?.id !== waiting.turnId) ||
                 (method === 'turn/completed' && params.turn?.id === waiting.turnId)) {
        waiting.expired = true;
        discover();
      }
      return;
    }
    // Discovery hints carry no billing evidence. Always verify the actual
    // latest turn and active status before subscribing to a replacement.
    if (method === 'thread/status/changed' && params.status?.type === 'active' && !bound) {
      discover();
      return;
    }
    if (method === 'turn/started' && isCloudId(params.turn?.id) && params.turn.id !== bound?.turnId) {
      if (bound) closing.add(id);
      discover();
      return;
    }
    if (!bound) return;
    if (method === 'thread/tokenUsage/updated' && !closing.has(id)) {
      const event = usageEvent(params, bound, now());
      if (event) sample(event);
    } else if (method === 'model/rerouted' && params.turnId === bound.turnId) {
      bound.model = bound.native ? modelId(params.toModel) : null;
    } else if (method === 'thread/closed' || (method === 'turn/completed' && params.turn?.id === bound.turnId)) {
      closing.add(id);
      discover();
    }
  };
  return history(session, async (call, lifetime) => {
    while (!signal.aborted && !lifetime.aborted) {
      let cursor, incomplete = false, more = false;
      const full = now() - lastFullScan >= 60_000;
      if (full) lastFullScan = now();
      rescan=false;
      const seen = new Set(), active = new Set();
      const departing = async id => {
        joined.delete(id);
        closing.delete(id);
        await call('thread/unsubscribe', { threadId: id }).catch(() => {});
      };
      const subscribe = async id => {
        try {
          // Verify the latest turn and active state immediately before joining.
          // Never send model, workspace, input or config overrides.
          const [page, meta] = await Promise.all([
            call('thread/turns/list', { threadId:id, itemsView:'notLoaded', sortDirection:'desc', limit:1 }),
            call('thread/read', { threadId:id, includeTurns:false }),
          ]);
          const turn = page?.data?.[0], thread = meta?.thread;
          if (thread?.id !== id || thread.status?.type !== 'active' || thread.parentThreadId ||
              !isCloudId(turn?.id) || turn.status !== 'inProgress' || signal.aborted || lifetime.aborted) return;
          const waiting = { threadId:id, turnId:turn.id, startedAt:turn.startedAt, early:[] };
          joining.set(id,waiting);
          const info = await call('thread/resume', { threadId:id, excludeTurns:true });
          if (signal.aborted || lifetime.aborted) return;
          if (waiting.expired || info?.thread?.id !== id || info.thread.status?.type !== 'active' ||
              info.thread.parentThreadId ||
              (info.resumeKind && info.resumeKind !== 'warm')) {
            await departing(id);
            return;
          }
          // Default Cloud reports "local" for some hosted executors. Only
          // accept this alias on the authenticated Codex Cloud connection.
          const native = ['openai','local'].includes(info.modelProvider ?? thread.modelProvider);
          const model = native ? modelId(info.model) : null, tier = tierOf(info.serviceTier);
          joined.set(id,{ threadId:id, turnId:turn.id, startedAt:turn.startedAt, checkedAt:now(), model:native ? waiting.model ?? model : null, tier, native });
          for (const event of waiting.early) sample({...event,model:native ? event.model ?? model : null,tier});
        } catch { incomplete = true; }
        finally { joining.delete(id); }
      };
      await Promise.all([...closing].map(departing));
      for (let pageIndex = 0; pageIndex < (full ? 6 : 1); pageIndex++) {
        if (signal.aborted || lifetime.aborted) return;
        const page = await call('thread/list', { limit:25, cursor, archived:false, sortKey:'updated_at' });
        if (!Array.isArray(page?.data)) throw new Error('history_response_invalid');
        const candidates = [];
        for (const thread of page.data) {
          if (!isCloudId(thread?.id) || active.has(thread.id)) continue;
          // A page cursor only makes absence ambiguous. An explicit idle status
          // invalidates a stale subscription even if turn/completed was lost.
          if (thread.status?.type !== 'active' || thread.parentThreadId) {
            if (joined.has(thread.id) && thread.status?.type) await departing(thread.id);
            continue;
          }
          active.add(thread.id);
          // A lost turn/started notification must not leave us bound to a
          // previous turn forever. Only use verified metadata for a rejoin.
          const prior = joined.get(thread.id);
          if (prior && now()-prior.checkedAt >= 15000) {
            prior.checkedAt=now();
            try {
              const latest=(await call('thread/turns/list',{threadId:thread.id,itemsView:'notLoaded',sortDirection:'desc',limit:1}))?.data?.[0];
              if(isCloudId(latest?.id) && latest.id!==prior.turnId && latest.status==='inProgress')await departing(thread.id);
            } catch { incomplete=true; }
          }
          if (!joined.has(thread.id)) candidates.push(thread.id);
        }
        // Capture recent active requests first, before fetching older pages.
        // Keep the number of concurrent metadata reads and subscriptions small.
        while (candidates.length && !signal.aborted && !lifetime.aborted) {
          const slots = Math.min(3,12-joined.size);
          if (slots <= 0) { incomplete = true; break; }
          await Promise.all(candidates.splice(0,slots).map(subscribe));
        }
        cursor = page.nextCursor;
        if (cursor == null || cursor === '') { cursor=null; break; }
        // The server filters some entries after pagination. An empty page can
        // still have a valid continuation. Repetition and the page cap bound us.
        if (typeof cursor !== 'string' || cursor.length>4096 || seen.has(cursor)) { incomplete=true; break; }
        seen.add(cursor);
      }
      if (signal.aborted || lifetime.aborted) return;
      more = !!cursor || incomplete;
      if (full) discoveryCapped = !!cursor && !incomplete;
      // A full recent-page window is a discovery bound, not a failed connection.
      // Keep verified listeners beyond the first page until completion.
      for (const id of [...joined.keys()]) {
        if (closing.has(id) || (!active.has(id) && !more)) await departing(id);
      }
      update({status:incomplete?'limited':'listening', watching:[...joined.keys()], discoveryCapped, checkedAt:now()});
      wake=new AbortController();
      const timeout = rescan ? Math.min(pollMs, 750) : pollMs;
      await delay(timeout, undefined, { signal: AbortSignal.any([lifetime,signal,wake.signal]) }).catch(() => {});
      wake=null;
    }
  }, { signal, notify });
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}
function store(path, value) {
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally { try { unlinkSync(temp); } catch {} }
}

// Reuse only an unchanged, committed, rollback-journal SQLite database.
// A peer may be writing it, so a missing file, a transaction or WAL mode
// always falls back to a fresh read through the normal accounting engine.
function ledgerRevision(dataDir, key) {
  const path = join(dataDir,'cloud-usage-v1',key+'.sqlite3');
  try {
    if (statSync(path+'-journal',{throwIfNoEntry:false}) || statSync(path+'-wal',{throwIfNoEntry:false})) return null;
    const file = lstatSync(path,{bigint:true});
    return file.isFile() && file.size > 0n ? [file.dev,file.ino,file.size,file.mtimeNs,file.mode].join(':') : null;
  } catch { return null; }
}

// One listener per Mac profile. The account and workspace must also match
// the grant saved by a deliberate enable action. A new login starts disabled.
export function createCloudRecorder({ dataDir, identity, telemetry, login = readManagedLogin,
  observe = watchActive, now = Date.now, retryMs = 10_000, flushMs = 1200 }) {
  const config = join(dataDir, 'cloud-recording-v1.json');
  const lock = join(dataDir, 'cloud-recording-v1.lock');
  const heartbeat = join(dataDir, 'cloud-recording-status-v1.json');
  const owner = randomUUID();
  let state = { status: 'off', watching: [] };
  let preview;
  let task, controller, timer, peerWatch, closed = false, batch = [], flushTimer, pending, currentKey, currentIdentity;
  let errors = 0, retryAt = 0, generation = 0;
  const enabled = () => {
    const saved = readJson(config);
    return saved?.identity && saved.identity === identity() && validKey(saved.key) ? saved : null;
  };
  function acquired() {
    try {
      const active = readJson(lock);
      if (active?.owner === owner) { const date = new Date(now()); utimesSync(lock, date, date); return true; }
      if (active && now() - statSync(lock).mtimeMs < 45_000) return false;
      if (active || statSync(lock, { throwIfNoEntry: false }) && now() - statSync(lock).mtimeMs > 45_000) unlinkSync(lock);
      writeFileSync(lock, JSON.stringify({ owner }), { mode: 0o600, flag: 'wx' });
      return true;
    } catch { return false; }
  }
  function release() {
    if (readJson(lock)?.owner === owner) {
      try { unlinkSync(lock); } catch {}
    }
  }
  function update(value) {
    state = { ...state, ...value };
    if (currentKey && readJson(lock)?.owner === owner) {
      try { store(heartbeat, { owner, key: currentKey, ...state, at: now() }); } catch {}
    }
  }
  async function flush() {
    clearTimeout(flushTimer);
    if (pending) { await pending; if (!batch.length) return; }
    if (!batch.length || !currentKey) return;
    const key = currentKey, sent = batch.splice(0, 512);
    pending = telemetry('cloud', { ledgerKey: key, events: sent }).then(() => {
      if (key === currentKey) update({ storageIssue: false, lastSampleAt: sent.at(-1).at });
    }).catch(() => {
      if (key !== currentKey) return;
      batch = [...sent, ...batch].slice(-512);
      update({ storageIssue: true });
    }).finally(() => { pending = null; });
    await pending;
    if (batch.length && !closed) flushTimer = setTimeout(flush, 5000);
  }
  function sample(event) {
    if (controller?.signal.aborted || closed || currentIdentity !== identity() || enabled()?.key !== currentKey ||
        readJson(lock)?.owner !== owner) return;
    if (batch.length >= 512) { update({ storageIssue: true }); return; }
    batch.push(event);
    if (batch.length === 1) flushTimer = setTimeout(flush, flushMs);
  }
  async function connect(saved, signal, session) {
    try {
      update({ status: 'connecting', watching: [] });
      session ||= await login();
      if (signal.aborted || session?.ledgerKey !== saved.key || saved.identity !== identity()) {
        update({ status: 'account_changed', watching: [] });
        return;
      }
      await observe({ session, signal, now, sample: event => {
        if (!signal.aborted && saved.key===currentKey) sample(event);
      }, update: value => {
        if (signal.aborted) return;
        errors = 0;
        update(value);
      } });
      if (!signal.aborted) throw new Error('connection_closed');
    } catch (e) {
      if (!signal.aborted) {
        update({ status: e?.code === 'login_required' ? 'login_required' : 'reconnecting', watching: [] });
        retryAt = now() + Math.min(180_000, retryMs * 2 ** Math.min(errors++, 4));
      }
    } finally {
      await flush();
    }
  }
  function tick(session) {
    if (closed) return;
    const saved = enabled();
    if (!saved || (currentKey && (currentKey !== saved.key || currentIdentity !== saved.identity))) {
      controller?.abort();
      release();
      if (!task) { currentKey = currentIdentity = null; batch = []; }
      state = { status: 'off', watching: [] };
      return;
    }
    if (!acquired()) { controller?.abort(); return; }
    if (!task && now() >= retryAt) {
      currentKey = saved.key;
      currentIdentity = saved.identity;
      controller = new AbortController();
      task = connect(saved, controller.signal, session).finally(() => { task = null; });
    } else update({});
  }
  function start(session) {
    if (closed) return;
    if (!timer) { timer = setInterval(tick, retryMs); timer.unref(); }
    // A second open panel can take the lock as soon as the first one exits.
    // Watch only our private directory. Polling still covers missed events,
    // crashed owners and filesystems that do not support notifications.
    if (!peerWatch) {
      try {
        peerWatch = watch(dataDir,{persistent:false},(event,file)=>{
          if (closed || event !== 'rename') return;
          if (file==='cloud-recording-v1.json' || (file==='cloud-recording-v1.lock' && !readJson(lock))) tick();
        });
        peerWatch.on('error',()=>{peerWatch?.close();peerWatch = null;});
      } catch { /* the retry interval can still take over */ }
    }
    tick(session);
  }
  async function setEnabled(value) {
    const attempt = ++generation;
    preview = undefined;
    const token = identity();
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!value) {
      store(config, { disabled: true });
      controller?.abort();
      await task;
      await flush();
      release();
      state = { status: 'off', watching: [] };
      currentIdentity = currentKey = null;
      errors = retryAt = 0;
      batch = [];
      return { enabled: false, ...state };
    }
    const session = await login();
    if (!validKey(session?.ledgerKey) || !token || token !== identity() || closed || attempt !== generation)
      return { enabled: false, status: 'account_changed', watching: [] };
    store(config, { identity: token, key: session.ledgerKey });
    retryAt = 0;
    start(session);
    return status();
  }
  function status() {
    const saved = enabled();
    if (!saved) return { enabled: false, status: 'off', watching: [] };
    const leader = readJson(lock);
    if (leader?.owner === owner && currentKey === saved.key) return { enabled: true, ...state };
    const peer = readJson(heartbeat);
    if (peer?.owner === leader?.owner && peer?.key === saved.key && now() - peer.at < 45_000) {
      const { key, owner, ...rest } = peer;
      return { enabled: true, ...rest };
    }
    return { enabled: true, status: 'connecting', watching: [] };
  }
  async function snapshot(threadId, includeSummaries = false) {
    const before = identity(), saved = enabled();
    if (saved) start();
    let key = saved?.key;
    // History remains readable when recording is off, but only for the
    // currently authenticated user. Never use a stale grant after logout.
    if (!key) {
      try { key = (await login()).ledgerKey; }
      catch { return { status: 'login_required', enabled: false, watching: [] }; }
    }
    if (!validKey(key) || !before || before !== identity()) return { status: 'account_changed', enabled: false, watching: [] };
    await flush();
    const revision = ledgerRevision(dataDir,key), at = now();
    if (revision && preview?.revision === revision && preview.identity === before && preview.key === key &&
        preview.threadId === threadId && preview.includeSummaries === includeSummaries &&
        at >= preview.at && at-preview.at < 30_000 && before === identity()) {
      return { ...status(), data: preview.data };
    }
    preview = undefined;
    const data = await telemetry('cloud', { ledgerKey: key, ...(threadId && { threadId }), includeSummaries });
    if (before !== identity()) return { status: 'account_changed', enabled: false, watching: [] };
    if (revision && revision === ledgerRevision(dataDir,key) && !closed) {
      preview = { revision, identity:before, key, threadId, includeSummaries, at, data };
    }
    return { ...status(), data };
  }
  async function close() {
    closed = true;
    preview = undefined;
    clearInterval(timer);
    peerWatch?.close();
    controller?.abort();
    await task;
    await flush();
    release();
  }
  return { start, status, snapshot, setEnabled, close };
}
