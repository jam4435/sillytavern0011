// 按需投影已有日志。禁止透传日志详情、提示词、正文、变量值及任意动态键名。
type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);

function stored(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

export function readSettlementSummary(pending: readonly unknown[], frontend?: {
  chatId: string;
  round?: { main?: { status?: string }; variable?: { applyStatus?: string } };
  changes?: { actualChanges: readonly unknown[] };
}) {
  let chatId = '';
  try {
    chatId = String(SillyTavern.getCurrentChatId?.() ?? '');
  } catch { /* 未绑定聊天时不推断来源 */ }
  if (!chatId) return null;
  const belongs = (entry: unknown): entry is Row =>
    row(entry) && row(entry.details) && entry.details.chatId === chatId;
  const logs = new Map<string, Row>();
  for (const source of [stored('era_diagnostics_v1'), stored('era_critical_diagnostics_v1'),
    stored('wuxia_history_event_forensics_v1'), pending]) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (!belongs(entry) || typeof entry.runtimeId !== 'string' || !Number.isSafeInteger(entry.sequence)) continue;
      logs.set(`${entry.runtimeId}:${entry.sequence}`, entry);
    }
  }
  const entries = [...logs.values()];
  const stages = entries.filter(e => e.event === 'history-event-forensics').map(e => (e.details as Row).stage);
  const count = (stage: string) => stages.filter(name => name === stage).length;
  const lifecycle = stored('wuxia_iframe_lifecycle_black_box_v1');
  const ui = frontend?.chatId === chatId ? frontend : undefined;
  const status = (s?: string) => s && ['idle', 'running', 'success', 'error', 'skipped',
    'waiting-write-done', 'verifying', 'pending'].includes(s) ? s : null;
  return {
    records: entries.length,
    transactions: stages.length ? {
      started: count('era-transaction-before'),
      confirmed: count('era-transaction-confirmed'),
      rereadConfirmed: count('era-transaction-reread-confirmed'),
      unconfirmed: count('era-transaction-unconfirmed'),
      duplicateSuppressed: count('era-transaction-duplicate-suppressed'),
      ackMismatch: count('era-transaction-ack-readback-mismatch'),
    } : null,
    branchAudits: entries.filter(e => e.event === 'history-branch-mk-lifecycle-audit').length || null,
    lifecycleRecords: Array.isArray(lifecycle) ? lifecycle.filter(belongs).length || null : null,
    mainStatus: status(ui?.round?.main?.status),
    variableStatus: status(ui?.round?.variable?.applyStatus),
    variableChanges: Array.isArray(ui?.changes?.actualChanges) ? ui.changes.actualChanges.length : null,
  };
}
