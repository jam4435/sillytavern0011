import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventEmitMock } from '../武侠/test/setup';
import { batchExpireEvents } from './era-event-operations.js';
import { writeEraTransactionResult } from './era-write-helper.js';
import { runGuardedTask } from './era-task-context.js';
import { buildSettlementProof } from './era-settlement-proof.js';

describe('确定性事务最终路径', () => {
  let stat: any;
  let guard: any;
  const calls = (event: string) => eventEmitMock.mock.calls.filter(([name]) => name === event);
  const ack = ({ transactionId }: any) => eventEmit('era:writeDone', { transactionId });
  const sync = ({ syncId }: any) => eventEmit('era:writeDone', { syncIds: [syncId], actions: { resync: true } });
  beforeEach(() => {
    stat = {};
    guard = Object.assign(() => {}, { settlementEvidence: {} });
    vi.mocked(getVariables).mockImplementation(() => ({ stat_data: structuredClone(stat) }) as never);
    vi.mocked(getChatMessages).mockReturnValue([{ message_id: 19, swipe_id: 0 }] as never);
    eventEmitMock.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('转义后的既有姓名在计算有效更新和删除时不会被丢弃', async () => {
    stat.角色数据 = { 甲__DOT__乙: { 修为: 3, 旧名: '丙' } };
    eventOn('era:transactionByObject', async detail => {
      stat.角色数据.甲__DOT__乙 = { 修为: 6 };
      await ack(detail);
    });
    const result = await writeEraTransactionResult([
      { type: 'update', payload: { 角色数据: { '甲.乙': { 修为: 6 } } } },
      { type: 'delete', payload: { 角色数据: { '甲.乙': { 旧名: {} } } } },
    ], 'escaped', { verifyFinal: true });
    expect(result.status).toBe('confirmed');
    expect(calls('era:transactionByObject')).toHaveLength(1);
  });

  it('切换 swipe 后拒绝核对旧证据，不同步新目标', async () => {
    eventOn('era:transactionByObject', ack);
    eventOn('manual_sync', sync);
    await runGuardedTask(guard, () => writeEraTransactionResult([
      { type: 'insert', payload: { user数据: { 修为: 20 } } },
    ], 'reward', { verifyFinal: true }));
    vi.mocked(getChatMessages).mockReturnValue([{ message_id: 19, swipe_id: 1 }] as never);
    stat.user数据 = { 修为: 20 };
    await expect(guard.settlementEvidence.pending.recheck()).rejects.toThrow('swipe');
    expect(calls('manual_sync')).toHaveLength(1);
    expect(calls('era:transactionByObject')).toHaveLength(1);
  });

  it('模板补全、转义键、数组归一与无关后写不影响角色目标，遗漏删除仍失败', () => {
    const patch = { 角色数据: { "甲.'乙": { 记录: [{ '名.称': '甲.乙' }], 修为: 3 } } };
    const proof = buildSettlementProof(patch, [
      { type: 'insert', payload: patch },
      { type: 'delete', payload: { 角色数据: { "甲.'乙": { 旧名: {} } } } },
    ]);
    const npc: any = { 记录: ['{"名__DOT__称":"甲.乙"}'], 修为: 3, $meta: {}, 来源: '后写' };
    const actual = { 角色数据: { 甲__DOT____SQUOTE__乙: npc } };
    expect(proof(actual)).toEqual([]);
    npc.旧名 = null;
    expect(proof(actual)).toEqual([['角色数据', "甲.'乙", '旧名']]);
  });

  it('先删后插再更新只核对最终值，不强制模板对象完全相等', async () => {
    stat.角色数据 = { 甲: { 修为: 1 } };
    eventOn('era:transactionByObject', async detail => {
      stat.角色数据.甲 = { 修为: 5, 名号: '默认值' };
      await ack(detail);
    });
    const operations = [
      { type: 'delete', payload: { 角色数据: { 甲: {} } } },
      { type: 'insert', payload: { 角色数据: { 甲: { 修为: 2 } } } },
      { type: 'update', payload: { 角色数据: { 甲: { 修为: 5 } } } },
    ];
    expect(await writeEraTransactionResult(operations, 'npc', { verifyFinal: true })).toEqual({ status: 'confirmed' });
    expect(calls('manual_sync')).toHaveLength(0);
  });

  it('仅归档未删除不得放行，同一凭据只重读，不重发或再同步', async () => {
    stat.事件系统 = { 未发生事件: { 过期甲: 1 } };
    eventOn('era:transactionByObject', async detail => {
      stat.事件系统.已失效事件 = { 过期甲: 1 };
      await ack(detail);
    });
    eventOn('manual_sync', sync);
    await expect(runGuardedTask(guard, () => batchExpireEvents(['过期甲'], { 过期甲: {} }))).resolves.toBe(false);
    const pending = guard.settlementEvidence.pending;
    expect(await pending.recheck()).toBe(false);
    delete stat.事件系统.未发生事件.过期甲;
    expect(await pending.recheck()).toBe(true);
    expect(guard.settlementEvidence.pending).toBeUndefined();
    expect(calls('era:transactionByObject')).toHaveLength(1);
    expect(calls('manual_sync')).toHaveLength(1);
  });

  it('计数已删但正文线索仍在，原上下文匹配同步后才确认', async () => {
    stat.后续事件线索计数 = { 甲: 1, 乙: 2 };
    stat.后续事件线索 = { 甲: '内容' };
    eventOn('era:transactionByObject', async detail => {
      stat.后续事件线索计数 = { 乙: 1 };
      await ack(detail);
    });
    eventOn('manual_sync', async detail => {
      delete stat.后续事件线索.甲;
      await sync(detail);
    });
    const result = await writeEraTransactionResult([
      { type: 'update', payload: { 后续事件线索计数: { 乙: 1 } } },
      { type: 'delete', payload: { 后续事件线索计数: { 甲: {} }, 后续事件线索: { 甲: {} } } },
    ], 'counter', { verifyFinal: true });
    expect(result.status).toBe('confirmed');
    expect(calls('manual_sync')).toHaveLength(1);
  });

  it('ACK 等待受总预算限制，迟到回执不触发再次派发或结算', async () => {
    vi.useFakeTimers();
    guard.deadline = Date.now() + 20;
    const writing = runGuardedTask(guard, () => writeEraTransactionResult([
      { type: 'insert', payload: { 角色数据: { 迟到: { 修为: 8 } } } },
    ], 'late', { verifyFinal: true }));
    await vi.advanceTimersByTimeAsync(21);
    expect(await writing).toEqual({ status: 'unconfirmed' });
    await ack(calls('era:transactionByObject')[0][1]);
    expect(calls('wuxia:turn-events-settled')).toHaveLength(0);
    expect(calls('era:transactionByObject')).toHaveLength(1);
    expect(calls('manual_sync')).toHaveLength(0);
  });
});
