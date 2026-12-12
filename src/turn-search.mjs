import { findCodexExecutable, withCodexAppServer } from './quota-provider.mjs';

// Supply a short literal the desktop's conversation search can match.
export function turnSearchText(entries, turnId) {
  for (const entry of entries ?? []) {
    if (entry.turnId !== turnId || entry.item?.type !== 'userMessage') continue;
    for (const part of entry.item.content ?? []) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      const text = part.text.replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi, '');
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || /^<\/?(?:environment_context|user_query)\b/i.test(line)) continue;
        return [...line].slice(0, 70).join('').trimEnd();
      }
    }
  }
  return null;
}

export async function readTurnSearch({ threadId, turnId, discover = findCodexExecutable, connect = withCodexAppServer }) {
  try {
    const executable = await discover();
    if (!executable) return null;
    return await connect({ executable }, async call => {
      const response = await call('thread/items/list', { threadId, turnId, limit: 3 });
      return turnSearchText(response?.data, turnId);
    });
  } catch {
    return null;
  }
}
