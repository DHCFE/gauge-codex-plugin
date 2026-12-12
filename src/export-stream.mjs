import { randomUUID } from 'node:crypto';
import { startTelemetry } from './usage-engine.mjs';

// Backpressure keeps the full file out of MCP results and off temporary disk.
// A slow first read can outlive an individual host call. Poll the same promise
// with one-use cursors, never restart a query or consume a second chunk.
const WAITING = Symbol('waiting');
export function createExportStream({identity, start = startTelemetry, chunkSize = 1024 * 1024,
  timeout = 45_000, pollMs = 4000, workTimeout = 180_000}) {
  const active = new Map();
  function dispose(item) {
    clearTimeout(item.timer);
    active.delete(item.cursor);
    if (item.child.exitCode === null && !item.child.killed) item.child.kill();
  }
  async function readChunk(item) {
    let content = '', done = false;
    while (!item.header || content.length < chunkSize) {
      const piece = await item.source.next();
      if (piece.done) { done = true; break; }
      content += piece.value;
      if (!item.header) {
        const end = content.indexOf('\n');
        if (end < 0 && content.length <= 2048) continue;
        if (end < 0 || end > 2048) throw new Error();
        item.header = JSON.parse(content.slice(0,end));
        if (item.header.format !== item.format || !['json','csv'].includes(item.header.format)) throw new Error();
        content = content.slice(end+1);
      }
    }
    if (!item.header || (done && !(await item.status))) throw new Error();
    return {content,done};
  }
  async function next(query, cursor) {
    const token = identity();
    for (const item of active.values()) if (item.token !== token) dispose(item);
    if (!token) throw new Error('无法核实当前账号。');
    let item;
    if (cursor) {
      item = active.get(cursor);
      if (!item || item.token !== token || item.busy) throw new Error('导出已过期，请重新开始。');
    } else {
      if (active.size >= 2) throw new Error('请等待当前导出完成。');
      const child = start({operation:'stream_export',request:query});
      const status = new Promise(resolve => {
        child.once('error',()=>resolve(false));
        child.once('close',code=>resolve(code===0));
      });
      item = {token, child, format:query.exportFormat, source:child.stdout[Symbol.asyncIterator](), status, cursor:randomUUID()};
      active.set(item.cursor, item);
    }
    item.busy = true;
    clearTimeout(item.timer);
    let poll;
    try {
      if (!item.reading) {
        item.startedAt = Date.now();
        item.reading = readChunk(item);
      }
      const result = await Promise.race([item.reading, new Promise(resolve=>{
        poll=setTimeout(()=>resolve(WAITING),pollMs);
      })]);
      if (token !== identity() || !active.has(item.cursor)) throw new Error();
      const pending = result === WAITING;
      if (pending && Date.now()-item.startedAt >= workTimeout) throw new Error();
      active.delete(item.cursor);
      const nextCursor = result.done ? null : randomUUID();
      if (!pending) item.reading = null;
      if (!nextCursor) dispose(item);
      else {
        item.busy = false;
        item.cursor = nextCursor;
        // Only an abandoned cursor expires after 45s. Time spent computing
        // while the client is still polling has a separate bounded deadline.
        item.timer = setTimeout(()=>dispose(item), timeout);
        item.timer.unref?.();
        active.set(nextCursor,item);
      }
      if (pending) return {status:'preparing',pending:true,format:item.format,content:'',nextCursor};
      return {...item.header,filename:'gauge-usage.'+item.format,content:result.content,nextCursor};
    } catch {
      dispose(item);
      throw new Error('导出中断，请重新导出。');
    } finally { clearTimeout(poll); }
  }
  return {next,close() { for(const item of active.values()) dispose(item); }};
}
