import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listeners } from '../../武侠/test/setup';

const diagnostics = vi.hoisted(() => ({
  createEraDiagnosticId: vi.fn(() => 'diagnostic-id'),
  getActiveEraDiagnosticTask: vi.fn(() => null),
  recordEraDiagnostic: vi.fn(),
  recordEraDiagnosticError: vi.fn(),
  startEraDiagnosticWatchdog: vi.fn(() => vi.fn()),
  updateEraDiagnosticState: vi.fn(),
}));

const messages = vi.hoisted(() => ({
  findLastAiMessage: vi.fn(() => ({ message_id: 7 })),
  getMessageContent: vi.fn(() => '正文'),
  updateMessageContent: vi.fn(async () => undefined),
}));

vi.mock('../utils/diagnostics', () => diagnostics);
vi.mock('../utils/message', () => messages);
vi.mock('../utils/constants', () => ({
  ERA_EVENT_EMITTER: { API_WRITE: 'era:apiWrite', WRITE_DONE: 'era:writeDone' },
}));
vi.mock('../utils/data', () => ({
  J: (value: unknown) => JSON.stringify(value),
  unescapeEraData: (value: unknown) => value,
}));
vi.mock('../utils/log', () => ({
  Logger: class {
    log = vi.fn();
    debug = vi.fn();
    warn = vi.fn();
    error = vi.fn();
  },
}));

describe('ERA API command write scheduling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('getChatMessages', vi.fn((id: string | number) =>
      Number(id) === 7 ? [{ message_id: 7, role: 'assistant' }] : []));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('75ms 延迟期间 A→B→A 不得把旧任务写入同楼号的新上下文', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let chat = 'A';
    vi.stubGlobal('SillyTavern', { getCurrentChatId: () => chat });
    const { updateByObject } = await import('./command');
    const { invalidateWriteContext } = await import('../utils/writeContext');
    updateByObject({ player: { hp: 10 } });
    chat = 'B'; invalidateWriteContext();
    chat = 'A'; invalidateWriteContext();
    await vi.advanceTimersByTimeAsync(100);
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
  });

  it('75ms 延迟期间切换同楼 swipe 时拒绝旧写入', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let swipe = 0;
    vi.stubGlobal('getChatMessages', vi.fn(() => [{ message_id: 7, role: 'assistant', swipe_id: swipe }]));
    messages.findLastAiMessage.mockImplementationOnce(() => ({ message_id: 7, swipe_id: 0 }));
    const { updateByObject } = await import('./command');
    updateByObject({ player: { hp: 10 } });
    swipe = 1;
    await vi.advanceTimersByTimeAsync(100);
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
  });

  it('同楼同 swipe 原位重生成替换 MK 时拒绝旧写入', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    messages.getMessageContent.mockReturnValueOnce('<era_data>{"era-message-key"="old"}</era_data>');
    messages.getMessageContent.mockReturnValueOnce('<era_data>{"era-message-key"="new"}</era_data>');
    const { updateByObject } = await import('./command');
    updateByObject({ player: { hp: 10 } });
    await vi.advanceTimersByTimeAsync(100);
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
  });

  it('消息写入在途时切档，不发旧任务的应用通知', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let finish!: () => void;
    messages.updateMessageContent.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const emit = vi.fn(async () => undefined);
    vi.stubGlobal('eventEmit', emit);
    const { updateByObject } = await import('./command');
    const { invalidateWriteContext } = await import('../utils/writeContext');
    updateByObject({ player: { hp: 10 } });
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledOnce());
    invalidateWriteContext();
    finish();
    await vi.waitFor(() => expect(diagnostics.recordEraDiagnosticError).toHaveBeenCalled());
    expect(emit).not.toHaveBeenCalledWith('era:apiWrite', expect.anything());
  });

  it('等待旧事务确认时切档会释放等待，新上下文可继续写入', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal('eventEmit', vi.fn(async () => undefined));
    const { transactionByObject, updateByObject } = await import('./command');
    const { invalidateWriteContext } = await import('../utils/writeContext');
    transactionByObject({ transactionId: 'old', operations: [{ type: 'insert', payload: { a: 1 } }] });
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect((listeners.get('era:writeDone') ?? new Set()).size).toBeGreaterThan(0));
    invalidateWriteContext();
    updateByObject({ b: 2 });
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledTimes(2));
  });

  it('事务校验失败明确标记尚未入队', async () => {
    const { transactionByObject } = await import('./command');
    expect(() => transactionByObject({ transactionId: '', operations: [] })).toThrow(
      expect.objectContaining({ eraWriteNotApplied: true, message: expect.stringContaining('transactionId') }),
    );
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
  });

  it('隐藏页同步入队会经 microtask 合并，并实际启动一次写入', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const eventEmit = vi.fn(async () => undefined);
    vi.stubGlobal('eventEmit', eventEmit);
    const { updateByObject } = await import('./command');

    updateByObject({ player: { hp: 10 } });
    updateByObject({ player: { mp: 20 } });

    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledOnce());

    const writtenText = messages.updateMessageContent.mock.calls[0][1];
    expect(writtenText).toContain('<VariableEdit>');
    expect(writtenText).toContain('{"player":{"hp":10,"mp":20}}');
    expect(eventEmit).toHaveBeenCalledWith('era:apiWrite', expect.objectContaining({ messageId: 7 }));
    expect(
      diagnostics.recordEraDiagnostic.mock.calls.some(
        ([source, event, details]) =>
          source === 'api-command' && event === 'scheduled-flush-started' && details.timerSource === 'microtask-hidden',
      ),
    ).toBe(true);
  });

  it('批事务按声明顺序一次更新消息并只发出一次带 transactionId 的 apiWrite', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const eventEmit = vi.fn(async (type: string) => {
      if (type === 'era:apiWrite') {
        const callbacks = [...(listeners.get('era:writeDone') ?? [])];
        await Promise.all(callbacks.map(fn => fn({
          message_id: 7, actions: { apiWrite: true }, transactionIds: ['checkout-42'],
        })));
      }
    });
    vi.stubGlobal('eventEmit', eventEmit);
    const { transactionByObject } = await import('./command');

    transactionByObject({
      transactionId: 'checkout-42',
      operations: [
        { type: 'delete', payload: { player: { obsolete: {} } } },
        { type: 'insert', payload: { player: { route: 'B' } } },
        { type: 'update', payload: { player: { hp: 80 } } },
      ],
    });

    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledOnce());

    const writtenText = messages.updateMessageContent.mock.calls[0][1] as string;
    expect(writtenText.indexOf('<VariableDelete>')).toBeLessThan(writtenText.indexOf('<VariableInsert>'));
    expect(writtenText.indexOf('<VariableInsert>')).toBeLessThan(writtenText.indexOf('<VariableEdit>'));
    expect(eventEmit).toHaveBeenCalledTimes(1);
    expect(eventEmit).toHaveBeenCalledWith(
      'era:apiWrite',
      expect.objectContaining({
        messageId: 7,
        transactionId: 'checkout-42',
        transactionIds: ['checkout-42'],
      }),
    );
  });

  it('批事务写回指定的历史 assistant 楼层，不回退到最新楼层', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const targetMessage = {
      message_id: 3,
      role: 'assistant',
      message: '触发总结的旧楼层',
      swipes: ['触发总结的旧楼层'],
      swipe_id: 0,
    };
    vi.stubGlobal(
      'getChatMessages',
      vi.fn((range: string | number) => Number(range) === 3 ? [targetMessage] : []),
    );
    const eventEmit = vi.fn(async (type: string, detail?: any) => {
      if (type === 'era:apiWrite') {
        const callbacks = [...(listeners.get('era:writeDone') ?? [])];
        await Promise.all(callbacks.map(fn => fn({
          message_id: detail?.messageId,
          actions: { apiWrite: true },
          transactionId: detail?.transactionId,
          transactionIds: detail?.transactionIds,
        })));
      }
    });
    vi.stubGlobal('eventEmit', eventEmit);
    const { transactionByObject } = await import('./command');

    transactionByObject({
      transactionId: 'summary-floor-3',
      targetMessageId: 3,
      operations: [
        { type: 'delete', payload: { user数据: { 人物经历: { 经历1: {} } } } },
        { type: 'insert', payload: { user数据: { 人物经历: { 阶段经历1: '总结内容' } } } },
      ],
    });

    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledOnce());
    expect(messages.updateMessageContent).toHaveBeenCalledWith(
      targetMessage,
      expect.stringContaining('<VariableDelete>'),
      expect.anything(),
    );
    const writtenText = messages.updateMessageContent.mock.calls[0][1] as string;
    expect(writtenText).toContain('<VariableDelete>');
    expect(writtenText).toContain('<VariableInsert>');
    expect(eventEmit).toHaveBeenCalledWith(
      'era:apiWrite',
      expect.objectContaining({
        messageId: 3,
        transactionId: 'summary-floor-3',
        transactionIds: ['summary-floor-3'],
      }),
    );
    expect(messages.findLastAiMessage).not.toHaveBeenCalled();
  });

  it('指定楼层不存在时拒绝写入，不会静默回退到最后一条 AI 消息', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal('getChatMessages', vi.fn(() => []));
    const eventEmit = vi.fn(async () => undefined);
    vi.stubGlobal('eventEmit', eventEmit);
    const { transactionByObject } = await import('./command');

    transactionByObject({
      transactionId: 'summary-missing-floor',
      targetMessageId: 12,
      operations: [{ type: 'insert', payload: { user数据: { 人物经历: { 阶段经历1: '总结内容' } } } }],
    });

    await vi.waitFor(() => {
      expect(
        diagnostics.recordEraDiagnostic.mock.calls.some(
          ([source, event, detail]) =>
            source === 'api-command' &&
            event === 'target-message-not-found' &&
            (detail as any)?.targetMessageId === 12,
        ),
      ).toBe(true);
    });
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
    expect(messages.findLastAiMessage).not.toHaveBeenCalled();
    expect(eventEmit).not.toHaveBeenCalledWith('era:apiWrite', expect.anything());
  });

  it('同一楼先插入参与事件再删除后续线索：前一事务未 writeDone 前不能修改消息发起后继事务', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal('eventEmit', vi.fn(async () => undefined));
    const { transactionByObject } = await import('./command');

    transactionByObject({
      transactionId: 'participant-insert',
      operations: [{ type: 'insert', payload: { 参与事件: { 事件06: { 结局: '' } } } }],
    });
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledTimes(1));

    transactionByObject({
      transactionId: 'followup-delete',
      operations: [{ type: 'delete', payload: { 后续事件线索: { 事件06: {} } } }],
    });
    await Promise.resolve();
    expect(messages.updateMessageContent).toHaveBeenCalledTimes(1);

    const firstListeners = [...(listeners.get('era:writeDone') ?? [])];
    expect(firstListeners.length).toBeGreaterThan(0);
    await Promise.all(firstListeners.map(fn => fn({
      message_id: 7,
      actions: { apiWrite: true },
      transactionIds: ['participant-insert'],
    })));
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledTimes(2));

    const secondListeners = [...(listeners.get('era:writeDone') ?? [])];
    await Promise.all(secondListeners.map(fn => fn({
      message_id: 7,
      actions: { apiWrite: true },
      transactionIds: ['followup-delete'],
    })));
  });

  it.each([
    [{ transactionId: 'tx', operations: [] }, 'operations'],
    [{ transactionId: '', operations: [{ type: 'insert', payload: {} }] }, 'transactionId'],
    [{ transactionId: 'tx', operations: [{ type: 'insert', payload: [] }] }, 'payload'],
    [{ transactionId: 'tx', operations: [{ type: 'replace', payload: {} }] }, 'type'],
  ])('拒绝非法批事务且不更新消息: %j', async (detail, expectedError) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal(
      'eventEmit',
      vi.fn(async () => undefined),
    );
    const { transactionByObject } = await import('./command');

    expect(() => transactionByObject(detail as never)).toThrow(expectedError);
    await Promise.resolve();
    expect(messages.updateMessageContent).not.toHaveBeenCalled();
  });

  it('任一 payload 无法序列化时不会部分入队', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal(
      'eventEmit',
      vi.fn(async () => undefined),
    );
    const { transactionByObject, updateByObject } = await import('./command');
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() =>
      transactionByObject({
        transactionId: 'broken-tx',
        operations: [
          { type: 'insert', payload: { shouldNotAppear: true } },
          { type: 'update', payload: circular },
        ],
      }),
    ).toThrow();

    updateByObject({ validAfterFailure: true });
    await vi.waitFor(() => expect(messages.updateMessageContent).toHaveBeenCalledOnce());
    const writtenText = messages.updateMessageContent.mock.calls[0][1] as string;
    expect(writtenText).toContain('validAfterFailure');
    expect(writtenText).not.toContain('shouldNotAppear');
  });
});
