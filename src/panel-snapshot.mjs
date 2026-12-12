import { readFileSync, statSync, mkdirSync, openSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const day = value => new Date(value).toLocaleDateString('sv-SE');

// The snapshot is shared by panel instances and MCP processes, never by conversations.
export function createPanelSnapshot({ dataDir, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), now = Date.now, version = 1 }) {
  const file = join(dataDir, `panel-snapshot-v${version}.json`), lock = file + '.lock';
  function identity() {
    try {
      const raw = readFileSync(join(codexHome, 'auth.json'), 'utf8'), auth = JSON.parse(raw);
      const tokens = auth.tokens;
      let subject;
      try {
        const claims = JSON.parse(Buffer.from((tokens.id_token || tokens.access_token).split('.')[1], 'base64url'));
        subject = claims['https://api.openai.com/auth']?.chatgpt_user_id || claims.sub;
      } catch { /* Without a stable user identity, invalidate on credential changes. */ }
      return digest(JSON.stringify([resolve(codexHome), auth.auth_mode, tokens?.account_id, subject || digest(raw)]));
    } catch (error) { return error.code === 'ENOENT' ? digest(resolve(codexHome) + ':logged-out') : null; }
  }
  function load() {
    try {
      if (statSync(file).size > 16 * 1024 * 1024) return null;
      const snapshot = JSON.parse(readFileSync(file, 'utf8'));
      if (!identity() || snapshot.identity !== identity() || snapshot.schema !== version || !Number.isFinite(snapshot.savedAt) || now() - snapshot.savedAt > 7 * 86400000 || snapshot.savedAt > now()) return null;
      return snapshot;
    } catch { return null; }
  }
  return {
    token: identity,
    read() {
      const snapshot = load();
      if (!snapshot) return null;
      const result = { savedAt: snapshot.savedAt, accountUsage: snapshot.accountUsage, quota: snapshot.quota };
      if (result.quota) {
        const q = result.quota, end = Date.parse(q.weekly?.period?.endAt);
        const expired=!Number.isFinite(end) || end <= now();
        if (expired) {
          q.weekly = null;
          q.estimate = null;
          q.pools = [];
        }
        for (const costs of [q.costs,q.costSummary]) {
          if (!costs) continue;
          if (expired) {
            costs.currentWindow=null;costs.currentCycle=null;costs.cycle=null;
          }
          if (day(costs.updatedAt) !== day(now()) ||
              costs.bucketTimeZone && costs.bucketTimeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
            costs.today = null;
            costs.last30Days = null;
            if (costs.history) costs.history.last30Days=null;
          }
        }
      }
      return result;
    },
    async save(key, value, token, startedAt = now(), offset = 0) {
      if (!['accountUsage', 'quota'].includes(key) || !token || token !== identity()) return;
      // A failed official read must not replace the last valid quota/cost snapshot.
      if (key === 'quota' && value?.status !== 'available') return;
      let fd, temporary;
      try {
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        for (let attempt = 0; attempt < 20; attempt++) {
          try { fd = openSync(lock, 'wx', 0o600); break; }
          catch (error) {
            if (error.code !== 'EEXIST') throw error;
            // Recover only abandoned locks, not another active writer.
            if (now() - statSync(lock).mtimeMs > 60000) { try { unlinkSync(lock); } catch {} }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        }
        if (fd === undefined || token !== identity()) return;
        const snapshot = load() || { schema: version, identity: token, revisions: {} };
        if ((snapshot.revisions?.[key] || 0) > startedAt) return;
        const stored = { ...value };
        if (key === 'quota') delete stored.cycleUsage;
        if (key === 'accountUsage') {
          if (offset) {
            const previous = snapshot.accountUsage;
            if (previous?.nextOffset !== offset || previous.conversations?.length !== offset) return;
            stored.conversations = [...previous.conversations, ...stored.conversations];
          }
          delete stored.threads;
          delete stored.breakdown;
        }
        snapshot[key] = stored;
        snapshot.revisions = { ...snapshot.revisions, [key]: startedAt };
        snapshot.savedAt = now();
        temporary = file + '.' + randomUUID();
        writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 });
        renameSync(temporary, file);
      } catch { /* Cache failure must never fail a live read. */ }
      finally {
        if (temporary) { try { unlinkSync(temporary); } catch {} }
        if (fd !== undefined) { closeSync(fd); try { unlinkSync(lock); } catch {} }
      }
    }
  };
}
