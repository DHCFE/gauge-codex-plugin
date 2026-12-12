import { $, put, reconcile } from './dom.js';
import { formatNumber as number, payload } from './account-model.js';
import { serviceTierLabel } from './conversation-cost.js';

const units = value => value.toLocaleString('en-US', { maximumFractionDigits: 6 });

export function createOfficialUsagePanel(callTool) {
  let currentThread = null, threadUsage, requestRevision = 0, threadReadAt = 0;
  let accountRead, accountReadAt = -Infinity;
  let conversationVisible = true;

  async function read(args) {
    return payload(await callTool({ name: 'get_official_usage', arguments: args }), 'officialUsage');
  }

  function renderThread() {
    const usage = threadUsage;
    const metrics = usage?.status === 'available' ? [
      ['官方美元用量', usage.nativeUsd, '$'],
      ['官方估算金额', usage.estimatedUsd, '$'],
      ['官方估算积分', usage.estimatedCredits, ''],
    ].filter(([, value]) => value != null) : [];
    const groups = usage?.groups ?? [];
    $('officialThreadUsage').hidden = !conversationVisible || !(metrics.length || groups.length);
    reconcile($('officialThreadMetrics'), metrics.map(([id, value, prefix]) => ({ id, value, prefix })),
      () => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="eyebrow"></div><div class="value mono"></div>';
        return el;
      }, (el, metric) => {
        el.firstChild.textContent = metric.id;
        el.lastChild.textContent = metric.prefix + units(metric.value);
      });
    $('officialThreadGroups').hidden = !groups.length;
    reconcile($('officialThreadRows'), groups.map((group, id) => ({ ...group, id })),
      createRow, (el, row) => {
        el.firstChild.textContent = [row.model, row.speed && serviceTierLabel(row.speed), row.reasoningEffort].filter(Boolean).join(' · ') || '模型未提供';
        el.lastChild.textContent = row.totalTokens == null ? '—' : number(row.totalTokens) + ' Tokens';
        el.title = [
          row.inputTokens == null ? null : '输入 ' + number(row.inputTokens),
          row.cachedInputTokens == null ? null : '缓存读取 ' + number(row.cachedInputTokens),
          row.outputTokens == null ? null : '输出 ' + number(row.outputTokens),
          row.estimatedCredits == null ? null : units(row.estimatedCredits) + ' 积分',
        ].filter(Boolean).join(' · ');
      });
  }

  function createRow() {
    const el = document.createElement('div');
    el.className = 'official-usage-row';
    el.innerHTML = '<span></span><span class="mono"></span>';
    return el;
  }

  function renderAccount(usage) {
    const available = usage?.status === 'available';
    $('officialMetrics').hidden = !available;
    put('officialLifetimeTokens', number(usage?.lifetimeTokens));
    const days = usage?.daily ?? [];
    const latest = days.at(-1);
    put('officialLatestDate', latest?.day ?? '最近记录');
    put('officialLatestTokens', number(latest?.tokens));
    put('officialUsageStatus', available ? '账号汇总 · 官方未按云端和本地拆分' : '官方账号用量暂不可用');
    $('officialDaily').hidden = !days.length;
    reconcile($('officialDailyRows'), [...days].reverse().map(day => ({ ...day, id: day.day })),
      createRow, (el, row) => {
        el.firstChild.textContent = row.day;
        el.lastChild.textContent = number(row.tokens);
      });
  }

  return {
    refreshAccount(force = false) {
      if (accountRead || (!force && Date.now() - accountReadAt < 60_000)) return accountRead;
      accountRead = read(force ? { force: true } : {}).then(renderAccount, () => renderAccount(null))
        .finally(() => { accountReadAt = Date.now(); accountRead = null; });
      return accountRead;
    },
    setVisible(visible) {
      conversationVisible = visible;
      renderThread();
    },
    async refreshThread(threadId, force = false) {
      const id = threadId ?? null;
      if (id !== currentThread) {
        currentThread = id;
        requestRevision++;
        threadUsage = null;
        threadReadAt = -Infinity;
        renderThread();
      }
      if (!id || (!force && Date.now() - threadReadAt < 60_000)) return;
      threadReadAt = Date.now();
      const revision = ++requestRevision;
      const next = await read({ thread_id: id, ...(force ? { force: true } : {}) }).catch(() => null);
      if (revision !== requestRevision) return;
      threadUsage = next;
      renderThread();
    },
  };
}
