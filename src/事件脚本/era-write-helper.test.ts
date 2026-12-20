import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventEmitMock } from '../武侠/test/setup';
import { buildTransactionExpectation, writeDirectChatVariablesResult, writeEraTransaction, writeEraTransactionResult } from './era-write-helper.js';
import { HISTORY_EVENT_FORENSICS_STORAGE_KEY } from '../shared/historyEventForensics';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const RECENT_SIGNATURE_TTL_FOR_TEST = 3001;

describe('writeEraTransaction', () => {
  it('事务模拟只复制写入路径，跳过历史账本，后续克隆失败也不污染原数据', () => {
    const stat_data = { 玩家: { 包裹: { 酒: 2 } }, NPC: { 未改: true } };
    const original = { stat_data, get EditLogs(): never { throw Error('不应访问账本'); } };
    const op = { type: 'update', payload: { 玩家: { 包裹: { 酒: 1 } } } };
    const { expectedStat } = buildTransactionExpectation(original, [op]);
    expect(expectedStat.NPC).toBe(stat_data.NPC);
    expect(expectedStat.玩家.包裹.酒).toBe(1);
    expect(() => buildTransactionExpectation(original, [op, { type: 'insert', payload: { 非法: BigInt(1) } }])).toThrow();
    expect(stat_data.玩家.包裹.酒).toBe(2);
  });
  let variables: any;

  beforeEach(() => {
    variables = {
      stat_data: {
        事件系统: {
          未发生事件: { 测试事件: { 年: 1 } },
          进行中事件: {},
        },
      },
    };
    vi.mocked(globalThis.getVariables).mockImplementation(() => clone(variables));
    vi.mocked(globalThis.getChatMessages).mockReturnValue([{ message_id: 7 }] as never);
    eventEmitMock.mockClear();
  });

  it('sends ordered operations once and matches writeDone by transactionId', async () => {
    eventOn('era:transactionByObject', async ({ transactionId, operations }: any) => {
      expect(operations.map((operation: any) => operation.type)).toEqual(['insert', 'delete']);
      variables.stat_data.事件系统.进行中事件.测试事件 = { 年: 2 };
      delete variables.stat_data.事件系统.未发生事件.测试事件;
      await eventEmit('era:writeDone', {
        transactionId,
        transactionIds: [transactionId],
        actions: { apiWrite: true },
      });
    });

    await expect(
      writeEraTransaction(
        [
          {
            type: 'insert',
            payload: { 事件系统: { 进行中事件: { 测试事件: { 年: 2 } } } },
          },
          {
            type: 'delete',
            payload: { 事件系统: { 未发生事件: { 测试事件: {} } } },
          },
        ],
        'test-transaction-success',
      ),
    ).resolves.toBe(true);

    const transactionCalls = eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject');
    expect(transactionCalls).toHaveLength(1);
    expect(transactionCalls[0][1]).toMatchObject({
      transactionId: expect.stringMatching(/^event-script-/),
      operations: expect.any(Array),
    });

    const forensicEntries = JSON.parse(localStorage.getItem(HISTORY_EVENT_FORENSICS_STORAGE_KEY) || '[]')
      .filter((entry: any) => entry.details?.reason === 'test-transaction-success');
    expect(forensicEntries.map((entry: any) => entry.details.stage)).toEqual([
      'era-transaction-before', 'era-transaction-confirmed',
    ]);
    expect(forensicEntries[0].details.transactionId).toBe(forensicEntries[1].details.transactionId);
    expect(forensicEntries[0].details.operations).toEqual([
      { type: 'insert', path: '事件系统.进行中事件.测试事件' },
      { type: 'delete', path: '事件系统.未发生事件.测试事件' },
    ]);
    expect(forensicEntries[0].details.eventSnapshot.eventSystemHash).not.toBe(
      forensicEntries[1].details.eventSnapshot.eventSystemHash,
    );
  });

  it('accepts a writeDone after 16 seconds, beyond the old 10-second window', async () => {
    vi.useFakeTimers();
    eventOn('era:transactionByObject', ({ transactionId }: any) => {
      setTimeout(() => {
        variables.stat_data.事件系统.进行中事件.测试事件 = { 年: 2 };
        void eventEmit('era:writeDone', {
          transactionId, transactionIds: [transactionId], actions: { apiWrite: true },
        });
      }, 16_000);
    });

    const write = writeEraTransaction([
      { type: 'insert', payload: { 事件系统: { 进行中事件: { 测试事件: { 年: 2 } } } } },
    ], 'test-ack-within-era-internal-window');

    await vi.advanceTimersByTimeAsync(16_001);
    await expect(write).resolves.toBe(true);
    const entries = JSON.parse(localStorage.getItem(HISTORY_EVENT_FORENSICS_STORAGE_KEY) || '[]');
    expect(entries.some((entry: any) =>
      entry.details?.reason === 'test-ack-within-era-internal-window' &&
      entry.details?.stage === 'era-transaction-unconfirmed'
    )).toBe(false);
  });

  it('waits for a matching manual_sync writeDone before deciding a message block failed', async () => {
    vi.useFakeTimers();
    vi.mocked(globalThis.getChatMessages).mockReturnValue([
      { message_id: 8, message: [
        '正文', '<VariableInsert>', JSON.stringify({ 匹配同步测试标记: 'written' }), '</VariableInsert>',
      ].join('\n') },
    ] as never);

    eventOn('manual_sync', ({ syncId }: any) => {
      // Other resync events must not be mistaken for this request's completion.
      void eventEmit('era:writeDone', { actions: { resync: true }, syncIds: ['unrelated-sync'] });
      setTimeout(() => {
        variables.stat_data.匹配同步测试标记 = 'written';
        void eventEmit('era:writeDone', {
          actions: { resync: true }, syncId, syncIds: [syncId],
        });
      }, 50);
    });

    let settled = false;
    const write = writeEraTransaction(
      [{ type: 'insert', payload: { 匹配同步测试标记: 'written' } }],
      'test-manual-sync-awaits-matching-id',
      { timeoutMs: 5, syncTimeoutMs: 100 },
    ).then(result => {
      settled = true;
      return result;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await expect(write).resolves.toBe(true);
    expect(eventEmitMock.mock.calls.some(([name, payload]) =>
      name === 'manual_sync' && typeof payload?.syncId === 'string'
    )).toBe(true);
  });

  it('does not auto-resend an applied timeout but can reapply after ERA rollback', async () => {
    vi.useFakeTimers();
    eventOn('era:transactionByObject', ({ operations }: any) => {
      expect(operations).toHaveLength(1);
      variables.stat_data.事务兜底标记 = 'written';
    });

    const firstWrite = writeEraTransaction(
      [{ type: 'insert', payload: { 事务兜底标记: 'written' } }],
      'test-transaction-timeout-applied',
      { timeoutMs: 5 },
    );
    await vi.advanceTimersByTimeAsync(10);
    await expect(firstWrite).resolves.toBe(true);

    const firstForensics = JSON.parse(localStorage.getItem(HISTORY_EVENT_FORENSICS_STORAGE_KEY) || '[]');
    expect(firstForensics.map((entry: any) => entry.details?.stage)).toContain('era-transaction-unconfirmed');
    expect(firstForensics.map((entry: any) => entry.details?.stage)).toContain('era-transaction-reread-result');
    expect(firstForensics.find((entry: any) => entry.details?.stage === 'era-transaction-unconfirmed')?.details)
      .toMatchObject({ isTimeout: true, transactionId: expect.any(String), signatureHash: expect.any(String) });

    expect(globalThis.getChatMessages).toHaveBeenCalledWith(-1, { include_swipes: true });
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'manual_sync')).toBe(true);
    const initialTransactionCount = eventEmitMock.mock.calls.filter(
      ([name]) => name === 'era:transactionByObject',
    ).length;

    delete variables.stat_data.事务兜底标记;
    await expect(
      writeEraTransaction(
        [{ type: 'insert', payload: { 事务兜底标记: 'written' } }],
        'test-transaction-timeout-applied-retry',
        { timeoutMs: 5 },
      ),
    ).resolves.toBe(false);
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(
      initialTransactionCount,
    );
    const duplicateDiagnostics = JSON.parse(localStorage.getItem(HISTORY_EVENT_FORENSICS_STORAGE_KEY) || '[]');
    expect(duplicateDiagnostics.find((entry: any) => entry.details?.stage === 'era-transaction-duplicate-suppressed')?.details)
      .toMatchObject({ duplicateState: 'recently-confirmed', signatureHash: expect.any(String) });

    await vi.advanceTimersByTimeAsync(RECENT_SIGNATURE_TTL_FOR_TEST);
    eventOn('era:transactionByObject', async ({ transactionId }: any) => {
      await eventEmit('era:writeDone', {
        transactionId,
        transactionIds: [transactionId],
        actions: { apiWrite: true },
      });
    });
    await expect(
      writeEraTransaction(
        [{ type: 'insert', payload: { 事务兜底标记: 'written' } }],
        'test-transaction-after-era-rollback',
        { timeoutMs: 5 },
      ),
    ).resolves.toBe(true);
    expect(variables.stat_data.事务兜底标记).toBe('written');
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(
      initialTransactionCount + 1,
    );
  });

  it('does not auto-resend when dispatch fails and reread cannot prove persistence', async () => {
    eventOn('era:transactionByObject', () => {
      throw new Error('transaction dispatch failed');
    });

    await expect(
      writeEraTransaction(
        [{ type: 'insert', payload: { 未落库标记: 'missing' } }],
        'test-transaction-dispatch-failed',
        { timeoutMs: 5 },
      ),
    ).resolves.toBe(false);

    expect(variables.stat_data.未落库标记).toBeUndefined();
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'manual_sync')).toBe(false);
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
  });

  it('仅明确标记未执行且回读无变化时允许手动重试', async () => {
    let fail = true;
    eventOn('era:transactionByObject', async ({ transactionId }: any) => {
      if (fail) {
        fail = false;
        throw Object.assign(new Error('not applied'), { eraWriteNotApplied: true });
      }
      await eventEmit('era:writeDone', { transactionId });
    });
    const operations = [{ type: 'insert', payload: { 明确未执行重试: 1 } }];
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'failed' });
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'confirmed' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(2);
  });

  it('即使标记未执行，回读有变化时仍保留未确认记录', async () => {
    eventOn('era:transactionByObject', () => {
      variables.stat_data.其他变化 = 1;
      throw Object.assign(new Error('not applied'), { eraWriteNotApplied: true });
    });
    const operations = [{ type: 'insert', payload: { 标记冲突测试: 1 } }];
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'unconfirmed' });
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'unconfirmed' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
  });

  it('manual-syncs a written variable block before deciding whether an unknown transaction landed', async () => {
    vi.useFakeTimers();
    vi.mocked(globalThis.getChatMessages).mockReturnValue([
      {
        message_id: 8,
        message: ['正文', '<VariableInsert>', JSON.stringify({ 消息块兜底标记: 'written' }), '</VariableInsert>'].join(
          '\n',
        ),
      },
    ] as never);
    eventOn('manual_sync', async ({ syncId }: any) => {
      variables.stat_data.消息块兜底标记 = 'written';
      await eventEmit('era:writeDone', {
        actions: { resync: true }, syncId, syncIds: [syncId],
      });
    });

    const write = writeEraTransaction(
      [{ type: 'insert', payload: { 消息块兜底标记: 'written' } }],
      'test-message-written-before-stat-applied',
      { timeoutMs: 5 },
    );
    await vi.advanceTimersByTimeAsync(10);

    await expect(write).resolves.toBe(true);
    expect(variables.stat_data.消息块兜底标记).toBe('written');
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'manual_sync')).toBe(true);
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
  });

  it('ACK 回读不一致仅记录诊断，不改变已确认结果或自动重试', async () => {
    eventOn('era:transactionByObject', async ({ transactionId }: any) => {
      await eventEmit('era:writeDone', { transactionId, transactionIds: [transactionId], actions: { apiWrite: true } });
    });
    await expect(writeEraTransaction([
      { type: 'insert', payload: { 事件系统: { 进行中事件: { 诊断事件: { 年: 3 } } } } },
    ], 'ack-readback-diagnostic-only')).resolves.toBe(true);
    const entries = JSON.parse(localStorage.getItem(HISTORY_EVENT_FORENSICS_STORAGE_KEY) || '[]');
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ details: expect.objectContaining({
        stage: 'era-transaction-ack-readback-mismatch', reason: 'ack-readback-diagnostic-only',
      }) }),
    ]));
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'manual_sync')).toHaveLength(0);
  });

  it('区分无效、无变更、在途重复和未确认，并阻止未知事务再次派发', async () => {
    vi.useFakeTimers();
    expect(await writeEraTransactionResult([])).toEqual({ status: 'invalid' });
    expect(await writeEraTransactionResult([{ type: 'update', payload: { 不存在: 2 } }])).toEqual({ status: 'invalid' });
    expect(await writeEraTransactionResult([
      { type: 'insert', payload: { 不可部分提交: 1 } }, { type: 'unknown', payload: {} },
    ])).toEqual({ status: 'invalid' });
    expect(await writeDirectChatVariablesResult('update', { 不存在: 1 })).toEqual({ status: 'invalid' });
    expect(await writeEraTransactionResult([
      { type: 'delete', payload: { 不存在的字段: {} } },
    ])).toEqual({ status: 'no-change' });

    const operations = [{ type: 'insert', payload: { 未确认去重测试: 1 } }];
    const first = writeEraTransactionResult(operations, 'unknown-result-test', { timeoutMs: 5 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'duplicate-in-flight' });
    await vi.advanceTimersByTimeAsync(10);
    expect(await first).toEqual({ status: 'unconfirmed' });
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'unconfirmed' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
    variables.stat_data.未确认去重测试 = 1;
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'no-change' });
  });

  it('等待 ACK 时切换 swipe 后不回读、不通知或同步新分支', async () => {
    let swipe = 0;
    vi.mocked(globalThis.getChatMessages).mockImplementation(() => [{ message_id: 7, swipe_id: swipe }] as never);
    let transactionId = '';
    eventOn('era:transactionByObject', (detail: any) => { transactionId = detail.transactionId; });
    const pending = writeEraTransactionResult([
      { type: 'insert', payload: { 切换分支测试: 1 } },
    ], 'swipe-switch-test', { timeoutMs: 1000 });
    await vi.waitFor(() => expect(transactionId).not.toBe(''));
    const readsBefore = vi.mocked(globalThis.getVariables).mock.calls.length;
    swipe = 1;
    await eventEmit('era:writeDone', { transactionId });
    expect(await pending).toEqual({ status: 'unconfirmed' });
    expect(vi.mocked(globalThis.getVariables).mock.calls.length).toBe(readsBefore);
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'manual_sync')).toBe(false);
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'era:variableWriteDone')).toBe(false);
  });

  it('直接写入的相同补丁在不同 swipe 使用各自的去重上下文', async () => {
    let swipe = 0;
    vi.mocked(globalThis.getChatMessages).mockImplementation(() => [{ message_id: 7, swipe_id: swipe }] as never);
    vi.mocked(globalThis.updateVariablesWith).mockImplementation(updater => updater({ stat_data: {} }));
    const payload = { 跨分支直接写入: 1 };
    expect(await writeDirectChatVariablesResult('insert', payload)).toEqual({ status: 'confirmed' });
    expect(await writeDirectChatVariablesResult('insert', payload)).toEqual({ status: 'duplicate-confirmed' });
    swipe = 1;
    expect(await writeDirectChatVariablesResult('insert', payload)).toEqual({ status: 'confirmed' });
    expect(globalThis.updateVariablesWith).toHaveBeenCalledTimes(2);
  });

  it('同楼原位重生成的新 MK 不会被旧 MK 的直接写入去重', async () => {
    let mk = 'old';
    vi.mocked(globalThis.getChatMessages).mockImplementation(() => [{
      message_id: 7, swipe_id: 0, message: `<era_data>{"era-message-key"="${mk}"}</era_data>`,
    }] as never);
    vi.mocked(globalThis.updateVariablesWith).mockImplementation(updater => updater({ stat_data: {} }));
    const payload = { 同楼新MK写入: 1 };
    expect(await writeDirectChatVariablesResult('insert', payload)).toEqual({ status: 'confirmed' });
    mk = 'new';
    expect(await writeDirectChatVariablesResult('insert', payload)).toEqual({ status: 'confirmed' });
    expect(globalThis.updateVariablesWith).toHaveBeenCalledTimes(2);
  });

  it('首次 MK 建立后仍抑制原来在途及未确认的事务', async () => {
    vi.useFakeTimers();
    let mk: string | null = null;
    vi.mocked(globalThis.getChatMessages).mockImplementation(() => [{
      message_id: 7, swipe_id: 0,
      message: mk ? `<era_data>{"era-message-key"="${mk}"}</era_data>` : '正文',
    }] as never);
    const operations = [{ type: 'insert', payload: { 首次MK并发保护: 1 } }];
    const first = writeEraTransactionResult(operations, 'initial-mk-inflight', { timeoutMs: 5 });
    await vi.advanceTimersByTimeAsync(1);
    mk = 'first-mk';
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'duplicate-in-flight' });
    await vi.advanceTimersByTimeAsync(10);
    expect(await first).toEqual({ status: 'unconfirmed' });
    expect(await writeEraTransactionResult(operations)).toEqual({ status: 'unconfirmed' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(1);
    mk = 'second-mk';
    const second = writeEraTransactionResult(operations, 'new-mk', { timeoutMs: 5 });
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual({ status: 'unconfirmed' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'era:transactionByObject')).toHaveLength(2);
  });

  it('一个聊天未确认记录达到上限时，其他聊天仍可写入', async () => {
    let chatId = 'capacity-chat-a';
    vi.mocked(SillyTavern.getCurrentChatId).mockImplementation(() => chatId);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const updater = vi.mocked(globalThis.updateVariablesWith);
    updater.mockImplementation((() => Promise.reject(new Error('unknown'))) as never);
    try {
      for (let i = 0; i < 1000; i++) {
        expect((await writeDirectChatVariablesResult('insert', { [`容量测试${i}`]: 1 })).status).toBe('unconfirmed');
      }
      expect((await writeDirectChatVariablesResult('insert', { 超过容量: 1 })).status).toBe('unconfirmed');
      expect(updater).toHaveBeenCalledTimes(1000);
      chatId = 'capacity-chat-b';
      updater.mockImplementation(callback => callback({ stat_data: {} }));
      expect((await writeDirectChatVariablesResult('insert', { 其他聊天: 1 })).status).toBe('confirmed');
      expect(updater).toHaveBeenCalledTimes(1001);
    } finally {
      warnings.mockRestore();
      vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('test-chat');
    }
  });

});
