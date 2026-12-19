// 代次在事件入口同步变更，防止 A→B→A 被相同聊天 ID 误判为原上下文。
let generation = 0;
const invalidationListeners = new Set<() => void>();

export function invalidateWriteContext() {
  generation++;
  for (const listener of [...invalidationListeners]) listener();
}

export function onWriteContextInvalidated(listener: () => void) {
  invalidationListeners.add(listener);
  return () => invalidationListeners.delete(listener);
}

export function captureWriteContext() {
  let chatId: unknown;
  try { chatId = SillyTavern.getCurrentChatId(); } catch { chatId = null; }
  return { generation, chatId };
}

export function isWriteContextCurrent(context: ReturnType<typeof captureWriteContext>) {
  const current = captureWriteContext();
  return context.chatId != null && current.chatId === context.chatId && current.generation === context.generation;
}

// 优先使用已有 MK；尚未注入 MK 时保留正文快照，以识别同一 swipe 原位替换。
export function getWriteTargetVersion(content: string | null | undefined) {
  const text = content ?? '';
  const mk = text.match(/<era_data>[\s\S]*?"era-message-key"\s*=\s*"([^"]+)"[\s\S]*?<\/era_data>/)?.[1];
  return mk ? `mk:${mk}` : `content:${text}`;
}

export function isWriteTargetVersionCurrent(version: string, content: string | null | undefined) {
  const current = content ?? '';
  if (version.startsWith('mk:')) return getWriteTargetVersion(current) === version;
  if (!version.startsWith('content:')) return false;
  const original = version.slice('content:'.length);
  // ensureMessageKey 会在正文开头注入 MK 及一个换行，除此之外正文必须一致。
  return current === original || current.replace(/^<era_data>[\s\S]*?<\/era_data>\n/, '') === original;
}
