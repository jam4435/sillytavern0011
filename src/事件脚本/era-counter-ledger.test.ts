import { afterEach, expect, it, vi } from 'vitest';
import { eligibleCounters, snapshotCounters } from './era-counter-ledger';

afterEach(() => vi.unstubAllGlobals());

function state(mk: string, log: unknown, count = 3) {
  return {
    stat_data: { 后续事件线索计数: { 旧: count, 到期: 1, 新: 3 } },
    ERAMetaData: { SelectedMks: { 7: mk }, EditLogs: { [mk]: log } },
  };
}

const start = snapshotCounters(state('a', [
  { path: '后续事件线索计数.旧', op: 'update', value_old: 3, value_new: 2 },
  { path: '后续事件线索计数.到期', op: 'delete', value_old: 1 },
], 2), { messageId: 7 });

it('仅补扣已回滚的旧线索，含已恢复的到期删除', () => {
  expect(eligibleCounters(start, null, state('b', '[]'), 7)).toEqual(new Set(['旧', '到期']));
  expect(eligibleCounters(start, null, state('b', [], 2), 7)).toEqual(new Set(['到期']));
  expect(eligibleCounters(start, null, state('b', [{ op: 'insert', path: '后续事件线索计数.旧' }]), 7))
    .toEqual(new Set(['到期']));
});

it('旧分支、日志缺失或损坏时不猜测补扣', () => {
  for (const vars of [state('a', []), state('b', undefined), state('b', '{')]) {
    expect(eligibleCounters(start, null, vars, 7).size).toBe(0);
  }
});

it('正文已经切换而账本仍指向上一版时拒绝结算', () => {
  vi.stubGlobal('getChatMessages', () => [{ message_id: 7, message: '<era_data>{"era-message-key"="b"}</era_data>' }]);
  expect(() => eligibleCounters(start, null, state('a', []), 7)).toThrow('未对齐');
});
