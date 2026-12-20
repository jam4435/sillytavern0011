import { expect, it, vi } from 'vitest';
import { readSettlementSummary } from './diagnosticSummary';

it('按当前聊天去重，忽略无归属记录，不回传正文或跨档前端指标，不落盘', () => {
  let chatId = 'a';
  vi.stubGlobal('SillyTavern', { getCurrentChatId: () => chatId });
  const entry = { runtimeId: 'test', sequence: 1, event: 'history-event-forensics',
    details: { chatId, stage: 'era-transaction-confirmed', text: '敏感正文' } };
  const frontend = { chatId, round: { main: { status: 'success' } }, changes: { actualChanges: [1] } };
  localStorage.setItem('wuxia_history_event_forensics_v1', JSON.stringify([entry]));
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  try {
    const result = readSettlementSummary([entry, { ...entry, sequence: 2, details: {} }], frontend);
    expect(result).toMatchObject({ records: 1, transactions: { confirmed: 1 }, variableChanges: 1 });
    expect(JSON.stringify(result)).not.toContain('敏感正文');
    chatId = 'b';
    expect(readSettlementSummary([entry], frontend)).toMatchObject({ records: 0, transactions: null, mainStatus: null, variableChanges: null });
    chatId = '';
    expect(readSettlementSummary([])).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
    localStorage.removeItem('wuxia_history_event_forensics_v1');
    vi.unstubAllGlobals();
  }
});
