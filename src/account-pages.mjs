import { randomUUID } from 'node:crypto';

// The app resource and the opening tool response both carry a first paint.
// Do not send thousands of complete conversations twice. The panel gets all
// rows using the normal cursor and filters across that full collection.
export function previewSnapshot(snapshot, limit = 80) {
  const account = snapshot?.accountUsage;
  if (!account || !Array.isArray(account.conversations) || account.conversations.length <= limit) return snapshot;
  const { conversations, byDay, byProject, byAgent, byModel, ...summary } = account;
  return { ...snapshot, accountUsage: { ...summary, preview: true,
    conversations: conversations.slice(0,limit), nextOffset: limit } };
}

function compactGroups(groups) {
  return groups?.map(({id,name,day,label,amountUsd,costComplete,estimatedTierRequests,defaultWriteTokens}) =>
    ({id,name,day,label,amountUsd,costComplete,estimatedTierRequests,defaultWriteTokens}));
}

// Pin pages to a single immutable read. A live conversation can change its
// position between calls, so rereading every offset can both skip and repeat rows.
export function createAccountPages({ account, snapshot, now = Date.now, onScan = () => {} }) {
  const cursors = new Map();
  const keyFor = args => JSON.stringify(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)));
  return async ({ pageToken, limit = 500, offset = 0, ...filters }) => {
    const token = snapshot.token(), startedAt = now(), key = keyFor(filters);
    for (const [id, item] of cursors) {
      if (item.expires <= startedAt || item.token !== token) cursors.delete(id);
    }
    let item = cursors.get(pageToken);
    if (offset || pageToken) {
      if (!item || key !== item.key || item.token !== token) throw new Error('列表已过期，请刷新对话列表。');
    } else {
      const raw = await account({...filters, _panel:true});
      if (token !== snapshot.token()) throw new Error('账号已切换，请刷新。');
      onScan(raw.coverage);
      // Only send the properties consumed by the embedded panel. Exports,
      // record IDs and per-request metadata are intentionally omitted.
      const {conversations, byModel, byDay, byProject, byAgent, summary, range, pricing,
        threadCount, observedAt, coverage, status, recordCount} = raw;
      const value = {conversations:conversations.map(row => {
        const {threadId,title,project,accountId,accountStatus,accountEvidence,relationship,
          rootThreadId,parentThreadId,forkedFromId,archived,updatedAt,createdAt,models,issues,usageStatus,total} = row;
        return {threadId,title,project,accountId,accountStatus,accountEvidence,relationship,
          rootThreadId,parentThreadId,forkedFromId,archived,updatedAt,createdAt,models,issues,usageStatus,total};
      }), byModel:compactGroups(byModel), byDay:compactGroups(byDay), byProject:compactGroups(byProject),
        byAgent:compactGroups(byAgent), summary, range, pricing, threadCount,
        observedAt, coverage, status, recordCount, nextOffset:null};
      if (!Object.keys(filters).length) await snapshot.save('accountUsage', value, token, startedAt);
      if (token !== snapshot.token()) throw new Error('账号已切换，请刷新。');
      item = {value, key, token, expires:now()+60_000};
      if (value.conversations.length > limit) {
        while (cursors.size >= 4) cursors.delete(cursors.keys().next().value);
        pageToken = randomUUID();
        cursors.set(pageToken, item);
      }
    }
    const rows = item.value.conversations.slice(offset, offset+limit);
    const nextOffset = offset+rows.length < item.value.conversations.length ? offset+rows.length : null;
    return {...(offset ? {threadCount:item.value.threadCount} : item.value),
      conversations:rows, nextOffset, pageToken:nextOffset === null ? null : pageToken};
  };
}

// Only catch up after an account read. A partially written final line waits
// for the next ordinary refresh and cannot cause an infinite indexing loop.
export function createIndexer({ read, delay = 250 }) {
  let timer, running = false, closed = false, stalled = 0;
  function consider(scan) {
    if (closed || running || timer || !(scan?.filesDeferred || scan?.filesCatchupPending)) return;
    timer = setTimeout(async () => {
      timer = null;
      if (closed) return;
      running = true;
      let next;
      try { next = await read(); }
      catch { return; }
      finally { running = false; }
      stalled = next.bytesRead > 0 ? 0 : stalled + 1;
      if (stalled < 3) consider(next);
    }, delay);
    timer.unref?.();
  }
  return { consider, close() { closed = true; clearTimeout(timer); } };
}
