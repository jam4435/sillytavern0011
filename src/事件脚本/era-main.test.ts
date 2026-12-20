import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventEmitMock, eventOnMock } from '../武侠/test/setup';

const logErrorMock = vi.fn();
const initializeEventListMock = vi.fn();
const needsEventRuntimeStateResetMock = vi.fn(() => false);
const resetLegacyEventRuntimeStateMock = vi.fn(async () => true);
const readHistoryCheckoutJournalMock = vi.fn();
const reconcileWorldEventArchiveMock = vi.fn();
const syncParticipationOutcomeStatesMock = vi.fn();
const cleanupInvalidParticipationEntriesMock = vi.fn();
const writeDirectAssignMock = vi.fn();
const writeDirectInsertMock = vi.fn();
const writeDirectUpdateMock = vi.fn();
const getVariablesMock = globalThis.getVariables as ReturnType<typeof vi.fn>;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

vi.mock('./era-utils.js', async importOriginal => ({
  ...await importOriginal<typeof import('./era-utils.js')>(),
  log: vi.fn(),
  logError: logErrorMock,
  logSuccess: vi.fn(),
  logWarning: vi.fn(),
  isDebugEnabled: vi.fn(() => false),
  hasParticipationEntry: vi.fn(() => false),
  isDebutEvent: vi.fn(() => false),
  formatDate: vi.fn(() => '测试时间'),
  attachEventMetadata: vi.fn((data, metadata) => data),
  deriveEventRuntimeDescriptor: vi.fn(name => ({ runtimeKey: name, kind: 'ordinary' })),
}));

vi.mock('./era-event-loader.js', () => ({
  loadEventDefinitionsFromWorldbook: vi.fn(async () => ({})),
  loadEventDefinitions: vi.fn(async () => ({})),
  loadEventManifest: vi.fn(async () => ({ events: [] })),
  loadEventCheckpointAtOrBefore: vi.fn(async () => null),
}));

vi.mock('./era-event-checker.js', () => ({
  isTimeForEvent: vi.fn(() => false),
  isEventDiscoverable: vi.fn(() => false),
  isTimeAfterEventEnd: vi.fn(() => false),
  isEventStartLocationSatisfied: vi.fn(() => true),
}));

vi.mock('./era-event-operations.js', () => ({
  initializeEventList: initializeEventListMock,
  batchStartEvents: vi.fn(),
  getPairedDebutEventName: vi.fn(() => null),
  batchCompleteDebutEvents: vi.fn(),
  playerJoinsEvents: vi.fn(),
  batchEndEvents: vi.fn(),
  batchExpireEvents: vi.fn(),
  persistRelativeEventRebase: vi.fn(),
  areEventPredecessorsCompleted: vi.fn(() => true),
  cleanupFollowupCluesForActiveParticipation: vi.fn(),
  cleanupFrontendEventClueArchiveByState: vi.fn(),
  cleanupInvalidParticipationEntries: cleanupInvalidParticipationEntriesMock,
}));

vi.mock('./era-participant-entry.js', () => ({
  getRumorScopeFromEventLocation: vi.fn(() => []),
  isLocationWithinRumorScope: vi.fn(() => false),
  normalizeLocationPath: vi.fn(value => value),
}));

vi.mock('./era-world-events.js', () => ({
  reconcileWorldEventArchive: reconcileWorldEventArchiveMock,
  syncParticipationOutcomeStates: syncParticipationOutcomeStatesMock,
}));

vi.mock('./era-runtime-state.js', () => ({
  needsEventRuntimeStateReset: needsEventRuntimeStateResetMock,
  resetLegacyEventRuntimeState: resetLegacyEventRuntimeStateMock,
}));

vi.mock('./era-turn-queue.js', () => ({
  buildFollowupCounterPlan: vi.fn(),
  createSerialTaskQueue: vi.fn(() => (work: () => unknown) => work()),
}));

vi.mock('./era-event-scheduler.js', () => ({
  deferredEncountersAtScope: () => new Set(),
  buildRelativeEventRebasePlan: vi.fn(() => ({
    firstEventName: null,
    orderedEventNames: [],
    deferredConditions: {},
  })),
  getManifestEventCandidateKeys: vi.fn(() => []),
  selectEarliestDiscoverableEventPerRegion: vi.fn(() => []),
  sortUnstartedEventsByTrigger: vi.fn(value => value),
}));

vi.mock('./era-write-helper.js', () => {
  const writeEraTransaction = vi.fn();
  return {
    writeDirectAssign: writeDirectAssignMock,
    writeDirectInsert: writeDirectInsertMock,
    writeDirectUpdate: writeDirectUpdateMock,
    waitForManualSyncWriteDone: vi.fn(),
    writeEraTransaction,
    writeEraTransactionResult: vi.fn(async (...args) => ({
      status: (await writeEraTransaction(...args)) ? 'confirmed' : 'unconfirmed',
    })),
  };
});

vi.mock('../shared/historyCheckoutJournal', () => ({
  readHistoryCheckoutJournal: readHistoryCheckoutJournalMock,
  isHistoryCheckoutJournalExpired: vi.fn(() => false),
}));

const validVariables = () => ({
  stat_data: {
    世界信息: { 时间: { 年: 1199, 月: 8, 日: 15, 时: 11 } },
    前端变量: { 事件运行时键版本: 3 },
    事件系统: { 未发生事件: {}, 进行中事件: {}, 已完成事件: {} },
    user数据: {},
  },
});

describe('ERA 主线初始化控制', () => {
  beforeEach(() => {
    vi.resetModules();
    logErrorMock.mockReset();
    initializeEventListMock.mockReset();
    needsEventRuntimeStateResetMock.mockReset().mockReturnValue(false);
    resetLegacyEventRuntimeStateMock.mockReset().mockResolvedValue(true);
    reconcileWorldEventArchiveMock.mockReset();
    syncParticipationOutcomeStatesMock.mockReset();
    cleanupInvalidParticipationEntriesMock.mockReset();
    writeDirectAssignMock.mockReset();
    writeDirectInsertMock.mockReset();
    writeDirectUpdateMock.mockReset();
    eventEmitMock.mockClear();
    readHistoryCheckoutJournalMock.mockReset().mockReturnValue(null);
    getVariablesMock.mockReset().mockReturnValue(validVariables());
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('test-chat');
    Object.assign(globalThis, {
      waitGlobalInitialized: vi.fn(() => new Promise(() => {})),
      toastr: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
    });
  });

  it('does not lose GameInitialized fired while first initialization is awaiting', async () => {
    initializeEventListMock.mockImplementation(async () => {
      if (initializeEventListMock.mock.calls.length === 1) {
        // Frontend can finish creating a game before initial initialize() returns.
        await eventEmit('GameInitialized', { timestamp: Date.now() + 100_000 });
      }
    });

    // @ts-expect-error Vite query isolates the event-script singleton.
    await import('./era-main.js?game-initialized-during-first-init');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(2));
    expect(initializeEventListMock).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.objectContaining({ rootBootstrap: true }),
    );
  });

  it('applies an opening checkpoint when character data contains only schema templates', async () => {
    const variables = validVariables() as any;
    variables.stat_data.事件系统.已失效事件 = {};
    variables.stat_data.角色数据 = { [String.fromCharCode(36) + 'template']: { 性别: '' } };
    getVariablesMock.mockReturnValue(variables);
    const loader = await import('./era-event-loader.js');
    vi.mocked(loader.loadEventCheckpointAtOrBefore).mockClear();
    vi.mocked(loader.loadEventCheckpointAtOrBefore).mockResolvedValueOnce({
      completedRuntimeKeys: [], characterState: {},
    } as never);
    initializeEventListMock.mockResolvedValue(undefined);

    // @ts-expect-error Vite query isolates the event-script singleton.
    await import('./era-main.js?checkpoint-with-character-template');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((detail: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(2));
    expect(loader.loadEventCheckpointAtOrBefore).toHaveBeenCalledWith(variables.stat_data.世界信息.时间);
    expect(initializeEventListMock).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.objectContaining({ rootBootstrap: true, applyCheckpoint: true }),
    );
  });

  it('开局检查点失败不降级，点击重载沿用开局模式且只提交一次', async () => {
    const variables = validVariables();
    Object.assign(variables.stat_data.事件系统, { 已失效事件: {} });
    getVariablesMock.mockReturnValue(variables);
    const loader = await import('./era-event-loader.js');
    const checkpoint = { completedRuntimeKeys: [], characterState: {} };
    vi.mocked(loader.loadEventCheckpointAtOrBefore)
      .mockRejectedValueOnce(new Error('checkpoint 404'))
      .mockResolvedValueOnce(checkpoint as never);
    // @ts-expect-error 独立模块实例
    await import('./era-main.js?checkpoint-reload');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    await eventEmit('GameInitialized', { timestamp: Date.now() + 100_000 });
    await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
    await eventEmit('era:writeDone', {});
    expect(initializeEventListMock).toHaveBeenCalledTimes(1);
    const retry = vi.mocked(toastr.error).mock.calls.at(-1)?.[2]?.onclick;
    expect(retry).toBeTypeOf('function');
    await retry?.();
    await retry?.();
    expect(initializeEventListMock).toHaveBeenCalledTimes(2);
    expect(initializeEventListMock).toHaveBeenLastCalledWith(
      expect.anything(), expect.objectContaining({ checkpoint, applyCheckpoint: true, rootBootstrap: true }),
    );
  });

  it('首次资源加载中切聊天，仅新聊天可初始化', async () => {
    const loader = await import('./era-event-loader.js');
    let release!: () => void;
    vi.mocked(loader.loadEventManifest).mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ events: [], contentHash: 'old' } as never);
    })).mockResolvedValueOnce({ events: [], contentHash: 'new' } as never);
    // @ts-expect-error 独立模块实例
    await import('./era-main.js?manifest-chat-switch');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('new-chat');
    await eventEmit(tavern_events.CHAT_CHANGED);
    release();
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    expect(initializeEventListMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ manifestHash: 'new' }));
  });

  it('切回同名聊天后旧重载提示失效，不能再次初始化', async () => {
    const loader = await import('./era-event-loader.js');
    vi.mocked(loader.loadEventManifest).mockRejectedValueOnce(new Error('manifest 404'));
    // @ts-expect-error 独立模块实例
    await import('./era-main.js?stale-resource-toast');
    await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
    const retry = vi.mocked(toastr.error).mock.calls.at(-1)?.[2]?.onclick;
    expect(retry).toBeTypeOf('function');
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('other');
    await eventEmit(tavern_events.CHAT_CHANGED);
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('test-chat');
    await eventEmit(tavern_events.CHAT_CHANGED);
    await retry?.();
    expect(initializeEventListMock).toHaveBeenCalledTimes(2);
    expect(loader.loadEventManifest).toHaveBeenCalledTimes(3);
  });

  it('does not overwrite existing NPCs with an opening checkpoint', async () => {
    const variables = validVariables() as any;
    variables.stat_data.事件系统.已失效事件 = {};
    variables.stat_data.角色数据 = {
      [String.fromCharCode(36) + 'template']: {},
      郭靖: { 状态: '已经存在' },
    };
    getVariablesMock.mockReturnValue(variables);
    const loader = await import('./era-event-loader.js');
    vi.mocked(loader.loadEventCheckpointAtOrBefore).mockClear();
    initializeEventListMock.mockResolvedValue(undefined);

    // @ts-expect-error Vite query isolates the event-script singleton.
    await import('./era-main.js?checkpoint-skips-existing-character');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((detail: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(2));
    expect(loader.loadEventCheckpointAtOrBefore).not.toHaveBeenCalled();
    expect(initializeEventListMock).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.objectContaining({ rootBootstrap: true, applyCheckpoint: false }),
    );
  });

  it('history checkout journal pending 时暂停初始化，commit 后恢复', async () => {
    vi.useFakeTimers();
    initializeEventListMock.mockResolvedValue(undefined);
    readHistoryCheckoutJournalMock.mockReturnValue({
      version: 1,
      transactionId: 'checkout-test',
      stage: 'activate_swipe',
      targetNodeId: 'node-1',
      targetLocator: {
        chatId: 'test-chat',
        chatName: 'test',
        userMessageId: 1,
        assistantMessageId: 2,
        swipeId: 1,
      },
      sourceHeadNodeId: 'node-0',
      sourceChatId: 'test-chat',
      sourceChatName: 'test',
      startedAt: Date.now(),
    });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?history-checkout-pause-test');
    expect(initializeEventListMock).not.toHaveBeenCalled();

    readHistoryCheckoutJournalMock.mockReturnValue({
      ...readHistoryCheckoutJournalMock.mock.results.at(-1)?.value,
      stage: 'commit',
    });
    await vi.advanceTimersByTimeAsync(150);
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
  });

  it('checkout 校验握手可在 journal pending 时完成非 root 初始化和稳定事件检查', async () => {
    const eventName = '射雕测试事件-checkout校验';
    const checkoutVariables = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & { 附近传闻: Record<string, string> };
    };
    checkoutVariables.stat_data.附近传闻 = { 旧分支传闻: '应在 checkout 校验前清除' };
    getVariablesMock.mockReturnValue(checkoutVariables);
    initializeEventListMock.mockResolvedValue(undefined);
    readHistoryCheckoutJournalMock.mockReturnValue({
      version: 1,
      transactionId: 'checkout-verify-test',
      stage: 'verify',
      targetNodeId: 'node-verify',
      targetLocator: {
        chatId: 'test-chat',
        chatName: 'test',
        userMessageId: 1,
        assistantMessageId: 2,
        swipeId: 0,
      },
      sourceHeadNodeId: 'node-source',
      sourceChatId: 'test-chat',
      sourceChatName: 'test',
      startedAt: Date.now(),
    });
    const loader = await import('./era-event-loader.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({
      [eventName]: {
        触发条件: { 类型: '时间', 年: 1300, 月: 1, 日: 1, 时: 0 },
        事件结束时间: { 年: 1300, 月: 1, 日: 2, 时: 0 },
        事件详情: 'checkout 校验事件',
        事件概要: 'checkout 校验事件',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
    });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?history-checkout-prepare-verification-test');
    await vi.waitFor(() =>
      expect(eventOnMock.mock.calls.some(([name]) => name === 'wuxia:history-checkout-prepare-verification')).toBe(
        true,
      ),
    );
    expect(initializeEventListMock).not.toHaveBeenCalled();

    const prepareListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'wuxia:history-checkout-prepare-verification')
      .at(-1)?.[1] as ((detail: { transactionId: string }) => Promise<void>) | undefined;
    await prepareListener?.({ transactionId: 'checkout-verify-test' });

    expect(initializeEventListMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rootBootstrap: false }),
    );
    expect(syncParticipationOutcomeStatesMock).toHaveBeenCalledTimes(1);
    expect(cleanupInvalidParticipationEntriesMock).toHaveBeenCalledTimes(1);
    expect(writeDirectAssignMock).toHaveBeenCalledWith({ 附近传闻: {} }, 'update-nearby-rumors');
    expect(initializeEventListMock.mock.invocationCallOrder[0]).toBeLessThan(
      syncParticipationOutcomeStatesMock.mock.invocationCallOrder[0],
    );
    expect(syncParticipationOutcomeStatesMock.mock.invocationCallOrder[0]).toBeLessThan(
      cleanupInvalidParticipationEntriesMock.mock.invocationCallOrder[0],
    );
    expect(eventEmitMock.mock.calls.some(([name]) => name === 'wuxia:history-event-state-stable')).toBe(false);
  });

  it('历史恢复发现旧事件运行时版本时拒绝直接清空事件变量', async () => {
    // 检出期间每 100ms 轮询一次，交给 setup 的 afterEach 清理，避免跨用例恢复初始化。
    vi.useFakeTimers();
    needsEventRuntimeStateResetMock.mockReturnValue(true);
    readHistoryCheckoutJournalMock.mockReturnValue({
      version: 1,
      transactionId: 'checkout-old-runtime-version',
      stage: 'sync_era',
      targetNodeId: 'node-old',
      targetLocator: {
        chatId: 'test-chat',
        chatName: 'test',
        userMessageId: 1,
        assistantMessageId: 2,
        swipeId: 0,
      },
      sourceHeadNodeId: 'node-source',
      sourceChatId: 'test-chat',
      sourceChatName: 'test',
      startedAt: Date.now(),
    });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?history-checkout-version-mismatch-test');
    // 模块内部的异步启动不会随 import 一起完成。
    const prepareListener = await vi.waitFor(() => {
      const listener = eventOnMock.mock.calls
        .filter(([name]) => name === 'wuxia:history-checkout-prepare-verification')
        .at(-1)?.[1];
      expect(listener).toBeDefined();
      return listener as (detail: { transactionId: string }) => Promise<void>;
    });
    await expect(prepareListener({ transactionId: 'checkout-old-runtime-version' }))
      .rejects.toThrow('禁止在历史检出期间直接清空事件状态');
    expect(resetLegacyEventRuntimeStateMock).not.toHaveBeenCalled();
    expect(initializeEventListMock).not.toHaveBeenCalled();
  });

  it('initializeEventList 抛错时初始化返回失败且不显示成功 toast', async () => {
    initializeEventListMock.mockRejectedValueOnce(new Error('测试初始化失败'));

    // Vite 支持 query-string 作为隔离的模块 URL，TypeScript 不解析该虚拟路径。
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?initialize-error-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(logErrorMock).toHaveBeenCalled());

    expect(logErrorMock).toHaveBeenCalledWith(
      expect.stringContaining('ERA 事件系统初始化失败'),
      expect.objectContaining({ message: '测试初始化失败' }),
    );
    expect(globalThis.toastr.success).not.toHaveBeenCalled();

    const gameInitializedListener = eventOnMock.mock.calls.find(([name]) => name === 'GameInitialized')?.[1] as
      ((signal: { timestamp: number }) => unknown) | undefined;
    initializeEventListMock.mockResolvedValue(undefined);
    gameInitializedListener?.({ timestamp: Date.now() });
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(globalThis.toastr.success).toHaveBeenCalledTimes(1));
  });

  it('GameInitialized 监听器可以立即合并重复调度请求', async () => {
    initializeEventListMock.mockResolvedValue(undefined);

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?initialize-dedupe-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls.find(([name]) => name === 'GameInitialized')?.[1] as
      ((signal: { timestamp: number }) => unknown) | undefined;
    expect(gameInitializedListener).toBeTypeOf('function');

    const signal = { timestamp: Date.now() + 1000 };
    gameInitializedListener?.(signal);
    gameInitializedListener?.(signal);
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(2));

    expect(initializeEventListMock).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'failed'] as const)(
    '回合事件结算 %s 时，仅在串行结算确认后发出明确的历史封存握手',
    async outcome => {
      const eventName = '天龙事件-异步结算竞态';
      const vars = validVariables();
      // 初始非 root 稳定检查不应撞上此测试特意延迟的结束事务。
      vars.stat_data.事件系统.进行中事件 = {};
      getVariablesMock.mockReturnValue(vars);
      initializeEventListMock.mockResolvedValue(undefined);

      const loader = await import('./era-event-loader.js');
      const checker = await import('./era-event-checker.js');
      const ops = await import('./era-event-operations.js');
      vi.mocked(loader.loadEventManifest).mockResolvedValue({
        events: [{ runtimeKey: eventName }], indexes: { byTrigger: [], byDiscovery: [] },
      } as never);
      vi.mocked(loader.loadEventDefinitions).mockResolvedValue({
        [eventName]: {
          触发条件: { 类型: '时间', 年: 1199, 月: 8, 日: 15, 时: 9 },
          事件结束时间: { 年: 1199, 月: 8, 日: 15, 时: 10 },
          事件地点: '大宋/牛家村',
          参与人物: [], insert: {}, update: {}, delete: {},
        },
      });
      vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      vi.mocked(ops.batchEndEvents).mockImplementation(async () => {
        await gate;
        if (outcome === 'failed') return false;
        delete vars.stat_data.事件系统.进行中事件[eventName];
        vars.stat_data.事件系统.已完成事件[eventName] = 1;
        return true;
      });

      // Vite 以 query 隔离事件脚本单例的串行队列。
      if (outcome === 'success') {
        // @ts-expect-error 测试用模块 query
        await import('./era-main.js?turn-settlement-success');
      } else {
        // @ts-expect-error 测试用模块 query
        await import('./era-main.js?turn-settlement-failed');
      }
      await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(eventOnMock.mock.calls.some(([name]) => name === 'wuxia:turn-completed')).toBe(true),
      );
      vars.stat_data.事件系统.进行中事件[eventName] = { 年: 1199, 月: 8, 日: 15, 时: 10 };
      vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(true);

      const confirmations: Array<{ roundId: string; status: string; messageId: number }> = [];
      const subscription = eventOn('wuxia:turn-events-settled', (detail: {
        roundId: string; status: string; messageId: number;
      }) => { confirmations.push(detail); });
      const handler = eventOnMock.mock.calls
        .filter(([name]) => name === 'wuxia:turn-completed')
        .at(-1)?.[1] as ((identity: { roundId: string; chatId: string; messageId: number }) => Promise<void>);

      const pending = handler({ roundId: 'round-seal-1', chatId: 'test-chat', messageId: 2 });
      await vi.waitFor(() => expect(ops.batchEndEvents).toHaveBeenCalledTimes(1));
      expect(confirmations).toHaveLength(0);
      release();
      await pending;
      expect(confirmations).toEqual([expect.objectContaining({
        roundId: 'round-seal-1', messageId: 2, status: outcome,
      })]);
      subscription.stop();
    },
  );

  it('已有进行中事件仅登记玩家参与，不再重复移动 NPC', async () => {
    const eventName = '射雕测试事件-开局到场';
    const eventLocation = '大宋/嘉兴府/牛家村';
    const variables = validVariables();
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.事件系统.进行中事件 = {
      [eventName]: { 年: 1199, 月: 8, 日: 16, 时: 11 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const definition = {
      事件地点: eventLocation,
      触发条件: { 类型: '时间', 年: 1199, 月: 8, 日: 15, 时: 10 },
      事件结束时间: { 年: 1199, 月: 8, 日: 16, 时: 11 },
      事件详情: '测试事件',
      事件概要: '测试概要',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };

    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName, location: eventLocation }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(operations.playerJoinsEvents).mockClear();

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?opening-participation-priority-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(operations.playerJoinsEvents).toHaveBeenCalledTimes(1));
    expect(operations.playerJoinsEvents).toHaveBeenCalledWith(
      [eventName],
      expect.objectContaining({
        [eventName]: definition,
      }),
    );
    expect(logErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining('定时参与人物入场失败'), expect.anything(),
    );
  });

  it('同一三级地点同批命中时只启动首事件并平移后续事件', async () => {
    const firstEvent = '射雕第一回01-郭杨邀饮说书人';
    const secondEvent = '射雕第一回02-曲三夜斗禁宫卫';
    const eventLocation = '大宋/临安府/牛家村';
    const variables = validVariables();
    variables.stat_data.世界信息.时间 = { 年: 1200, 月: 8, 日: 15, 时: 17, 分: 10 } as never;
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const definitions = {
      [firstEvent]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 17 },
        事件结束时间: { 年: 1200, 月: 8, 日: 15, 时: 19 },
        事件详情: '第一事件',
        事件概要: '第一事件完成',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
      [secondEvent]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20 },
        事件结束时间: { 年: 1200, 月: 8, 日: 16, 时: 0 },
        事件详情: '第二事件',
        事件概要: '第二事件完成',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
    };
    const deferredCondition = { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20, 分: 10 };

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [
        { runtimeKey: firstEvent, location: eventLocation },
        { runtimeKey: secondEvent, location: eventLocation },
      ],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue(definitions);
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([firstEvent, secondEvent]);
    vi.mocked(scheduler.buildRelativeEventRebasePlan).mockReturnValue({
      firstEventName: firstEvent,
      orderedEventNames: [firstEvent, secondEvent],
      deferredConditions: { [secondEvent]: deferredCondition },
    });
    vi.mocked(checker.isTimeForEvent).mockImplementation((_time, _definition, eventName) => eventName === firstEvent);
    vi.mocked(checker.isEventDiscoverable).mockImplementation(
      (_time, _definition, _stat, _definitions, eventName) => eventName === secondEvent,
    );
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(operations.persistRelativeEventRebase).mockClear().mockResolvedValue(true);
    vi.mocked(operations.batchStartEvents).mockClear();
    vi.mocked(operations.playerJoinsEvents).mockClear();

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?relative-event-rebase-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 200_000 });

    await vi.waitFor(() =>
      expect(operations.persistRelativeEventRebase).toHaveBeenCalledWith({ [secondEvent]: deferredCondition }),
    );
    expect(operations.batchStartEvents).toHaveBeenCalledWith([firstEvent], definitions, {
      currentTime: variables.stat_data.世界信息.时间,
      earlyEventNames: [firstEvent],
    });
    // 在场玩家的参与记录由 batchStartEvents 同一 ERA 事务写入，不再二次参与。
    expect(operations.playerJoinsEvents).not.toHaveBeenCalled();
    expect(vi.mocked(operations.batchStartEvents).mock.calls.flatMap(([eventNames]) => eventNames)).not.toContain(
      secondEvent,
    );
  });

  it('已平移的未发生事件在新触发时间前不能再次被弹性提前启动', async () => {
    const eventName = '射雕第一回02-曲三夜斗禁宫卫';
    const eventLocation = '大宋/临安府/牛家村';
    const shiftedCondition = { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20, 分: 10 };
    const variables = validVariables();
    variables.stat_data.世界信息.时间 = { 年: 1200, 月: 8, 日: 15, 时: 19, 分: 0 } as never;
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.事件系统.未发生事件 = { [eventName]: shiftedCondition };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const definition = {
      事件地点: eventLocation,
      触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20 },
      事件结束时间: { 年: 1200, 月: 8, 日: 16, 时: 0 },
      事件详情: '第二事件',
      事件概要: '第二事件完成',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };
    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName, location: eventLocation }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([eventName]);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(true);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(operations.batchStartEvents).mockClear();
    vi.mocked(operations.playerJoinsEvents).mockClear();

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?rebased-event-lock-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 300_000 });
    await vi.waitFor(() => expect(checker.isEventDiscoverable).toHaveBeenCalled());

    expect(operations.batchStartEvents).not.toHaveBeenCalled();
    expect(operations.playerJoinsEvents).not.toHaveBeenCalled();
  });

  it('远方事件进入提前窗口后写入前端可发现事件，但不会提前开始', async ({ onTestFinished }) => {
    const eventName = '射雕第一回03-远方风波';
    const eventLocation = '大宋/临安府/牛家村';
    const variables = validVariables();
    variables.stat_data.user数据 = { 所在位置: '大理/大理城/城南' };
    variables.stat_data.事件系统.未发生事件 = {
      [eventName]: { 类型: '时间', 年: 1200, 月: 8, 日: 20, 时: 11 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const definition = {
      事件地点: eventLocation,
      触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 20, 时: 11 },
      事件结束时间: { 年: 1200, 月: 8, 日: 21, 时: 11 },
      事件引子: '临安府近来暗流涌动。',
      事件详情: '远方事件',
      事件概要: '远方事件完成',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };
    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName, location: eventLocation, triggerHour: 1 }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([eventName]);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    const realChecker = await vi.importActual<typeof checker>('./era-event-checker.js');
    const realScheduler = await vi.importActual<typeof scheduler>('./era-event-scheduler.js');
    const now = variables.stat_data.世界信息.时间;
    expect(realChecker.isEventDiscoverable(now, definition)).toBe(false);
    now.年 = 1200; // 8 月 15 日，距事件开始还有 5 天。
    vi.mocked(checker.isEventDiscoverable).mockImplementation(realChecker.isEventDiscoverable);
    vi.mocked(scheduler.selectEarliestDiscoverableEventPerRegion)
      .mockImplementation(realScheduler.selectEarliestDiscoverableEventPerRegion);
    onTestFinished(() => {
      vi.mocked(checker.isEventDiscoverable).mockReset();
      vi.mocked(scheduler.selectEarliestDiscoverableEventPerRegion).mockReset();
    });
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?remote-discoverable-event-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 300_000 });

    await vi.waitFor(() =>
      expect(writeDirectInsertMock).toHaveBeenCalledWith(
        {
          前端变量: {
            可发现事件: {
              [eventName]: `临安府近来暗流涌动。 [测试时间/${eventLocation}]`,
            },
          },
        },
        'initialize-discoverable-events',
      ),
    );
    expect(operations.batchStartEvents).not.toHaveBeenCalled();
    expect(operations.playerJoinsEvents).not.toHaveBeenCalled();
  });

  it('已平移事件到点时优先启动且不会被新候选再次重排', async () => {
    const committedEvent = '已承诺事件';
    const newCandidate = '新候选事件';
    const eventLocation = '大宋/临安府/牛家村';
    const shiftedCondition = { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 12 };
    const variables = validVariables();
    variables.stat_data.世界信息.时间 = { 年: 1200, 月: 8, 日: 15, 时: 12 } as never;
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.事件系统.未发生事件 = { [committedEvent]: shiftedCondition };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const definitions = {
      [committedEvent]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 16, 时: 20 },
        事件结束时间: { 年: 1200, 月: 8, 日: 17, 时: 0 },
        事件详情: '已承诺事件',
        事件概要: '已承诺事件完成',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
      [newCandidate]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 16, 时: 18 },
        事件结束时间: { 年: 1200, 月: 8, 日: 16, 时: 21 },
        事件详情: '新候选事件',
        事件概要: '新候选事件完成',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
    };
    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [
        { runtimeKey: committedEvent, location: eventLocation },
        { runtimeKey: newCandidate, location: eventLocation },
      ],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue(definitions);
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([committedEvent, newCandidate]);
    vi.mocked(scheduler.sortUnstartedEventsByTrigger).mockImplementation(value => value);
    vi.mocked(scheduler.buildRelativeEventRebasePlan).mockClear();
    vi.mocked(checker.isTimeForEvent).mockImplementation(
      (_time, _definition, eventName) => eventName === committedEvent,
    );
    vi.mocked(checker.isEventDiscoverable).mockImplementation(
      (_time, _definition, _stat, _definitions, eventName) => eventName === newCandidate,
    );
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(operations.persistRelativeEventRebase).mockClear();
    vi.mocked(operations.batchStartEvents).mockClear();
    vi.mocked(operations.playerJoinsEvents).mockClear();

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?committed-event-priority-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 400_000 });

    await vi.waitFor(() => expect(operations.batchStartEvents).toHaveBeenCalled());
    expect(scheduler.buildRelativeEventRebasePlan).not.toHaveBeenCalled();
    expect(operations.persistRelativeEventRebase).not.toHaveBeenCalled();
    expect(operations.batchStartEvents).toHaveBeenCalledWith([committedEvent], definitions, {
      currentTime: variables.stat_data.世界信息.时间,
      earlyEventNames: [committedEvent],
    });
    expect(vi.mocked(operations.batchStartEvents).mock.calls.flatMap(([eventNames]) => eventNames)).not.toContain(
      newCandidate,
    );
    expect(operations.playerJoinsEvents).not.toHaveBeenCalledWith([newCandidate], definitions);
  });

  it('清理非法参与条目后使用回读快照在同轮重新加入', async () => {
    const eventName = '射雕测试事件-清理后加入';
    const eventLocation = '大宋/嘉兴府/牛家村';
    const variables = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & { 参与事件: Record<string, unknown> };
    };
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.参与事件 = { [eventName]: { 非法字段: true } };
    variables.stat_data.事件系统.进行中事件 = {
      [eventName]: { 年: 1199, 月: 8, 日: 16, 时: 11 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const utils = await import('./era-utils.js');
    const definition = {
      事件地点: eventLocation,
      触发条件: { 类型: '时间', 年: 1199, 月: 8, 日: 15, 时: 10 },
      事件结束时间: { 年: 1199, 月: 8, 日: 16, 时: 11 },
      事件详情: '测试事件',
      事件概要: '测试概要',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };

    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName, location: eventLocation }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(utils.hasParticipationEntry).mockImplementation((participation, name) =>
      Object.prototype.hasOwnProperty.call(participation || {}, name),
    );
    vi.mocked(operations.cleanupInvalidParticipationEntries).mockImplementation(async () => {
      variables.stat_data.参与事件 = {};
      return 1;
    });
    vi.mocked(operations.playerJoinsEvents).mockClear();

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?opening-participation-cleanup-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(operations.playerJoinsEvents).toHaveBeenCalledTimes(1));
    expect(operations.playerJoinsEvents).toHaveBeenCalledWith([eventName], expect.any(Object));
  });

  it('纯时间事件若开始和结束都已过去则直接历史结算，不先启动再结束', async () => {
    const eventName = '射雕测试事件-完全错过时间窗';
    const eventLocation = '大宋/嘉兴府/牛家村';
    const variables = validVariables();
    variables.stat_data.世界信息.时间 = { 年: 1200, 月: 8, 日: 20, 时: 12 };
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.事件系统.未发生事件 = {
      [eventName]: { 类型: '时间', 年: 1200, 月: 8, 日: 10, 时: 10 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    const definition = {
      事件地点: eventLocation,
      触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 10, 时: 10 },
      事件结束时间: { 年: 1200, 月: 8, 日: 11, 时: 10 },
      事件详情: '已经完全错过的历史事件',
      事件概要: '历史结算',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };

    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName, location: eventLocation, triggerHour: 1, endHour: 2 }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([eventName]);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(true);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(true);
    vi.mocked(operations.batchStartEvents).mockClear();
    vi.mocked(operations.batchExpireEvents).mockClear();
    vi.mocked(operations.batchEndEvents)
      .mockClear()
      .mockImplementation(async (eventNames, _definitions, options) => {
        expect(options).toEqual({ deleteUnstarted: true, silent: true });
        eventNames.forEach(name => {
          delete variables.stat_data.事件系统.未发生事件[name];
          variables.stat_data.事件系统.已完成事件[name] = 0;
        });
        return true;
      });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?fully-expired-time-event-direct-settlement-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(operations.batchEndEvents).toHaveBeenCalledTimes(1));
    expect(operations.batchEndEvents).toHaveBeenCalledWith(
      [eventName],
      expect.objectContaining({ [eventName]: definition }),
      { deleteUnstarted: true, silent: true },
    );
    expect(operations.batchStartEvents).not.toHaveBeenCalled();
    expect(operations.batchExpireEvents).not.toHaveBeenCalled();
  });

  it('定时人物入场只处理本轮尚未结束的事件', async () => {
    const activeEvent = '射雕测试事件-仍在进行';
    const endedEvent = '射雕测试事件-已经结束';
    const variables = validVariables();
    variables.stat_data.事件系统.进行中事件 = {
      [activeEvent]: { 年: 1199, 月: 8, 日: 16, 时: 11 },
      [endedEvent]: { 年: 1199, 月: 8, 日: 14, 时: 11 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const definitions = Object.fromEntries(
      [activeEvent, endedEvent].map(eventName => [
        eventName,
        {
          事件地点: '大宋/嘉兴府/牛家村',
          触发条件: { 类型: '时间', 年: 1199, 月: 8, 日: 13, 时: 10 },
          事件结束时间: variables.stat_data.事件系统.进行中事件[eventName],
          事件详情: '测试事件',
          事件概要: '测试概要',
          参与人物: [],
          insert: {},
          update: {},
          delete: {},
        },
      ]),
    );

    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [activeEvent, endedEvent].map(runtimeKey => ({ runtimeKey })),
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue(definitions);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockImplementation((_currentTime, endTime) => endTime.日 === 14);
    vi.mocked(operations.batchEndEvents).mockImplementation(async eventNames => {
      eventNames.forEach(eventName => {
        delete variables.stat_data.事件系统.进行中事件[eventName];
        variables.stat_data.事件系统.已完成事件[eventName] = 0;
      });
      return true;
    });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?opening-active-participants-only-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const gameInitializedListener = eventOnMock.mock.calls
      .filter(([name]) => name === 'GameInitialized')
      .at(-1)?.[1] as ((signal: { timestamp: number }) => unknown) | undefined;
    gameInitializedListener?.({ timestamp: Date.now() + 100_000 });

    await vi.waitFor(() => expect(operations.batchEndEvents).toHaveBeenCalled());
    expect(operations.batchEndEvents).toHaveBeenCalledWith([endedEvent], expect.any(Object));
    expect(operations.batchStartEvents).not.toHaveBeenCalled();
  });

  it('当前事件结算后立即复检并启动同地点已到时的下一事件', async () => {
    const endingEvent = '射雕第一回01-即将结算';
    const nextEvent = '射雕第一回02-等待接驳';
    const eventLocation = '大宋/临安府/牛家村';
    const variables = validVariables();
    variables.stat_data.世界信息.时间 = { 年: 1200, 月: 8, 日: 15, 时: 20 };
    variables.stat_data.user数据 = { 所在位置: eventLocation };
    variables.stat_data.事件系统.未发生事件 = {
      [nextEvent]: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20 },
    };
    variables.stat_data.事件系统.进行中事件 = {
      [endingEvent]: { 年: 1200, 月: 8, 日: 15, 时: 19 },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const scheduler = await import('./era-event-scheduler.js');
    const definitions = {
      [endingEvent]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 17 },
        事件结束时间: { 年: 1200, 月: 8, 日: 15, 时: 19 },
        事件详情: '旧事件',
        事件概要: '旧事件结束',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
      [nextEvent]: {
        事件地点: eventLocation,
        触发条件: { 类型: '时间', 年: 1200, 月: 8, 日: 15, 时: 20 },
        事件结束时间: { 年: 1200, 月: 8, 日: 16, 时: 0 },
        事件详情: '下一事件',
        事件概要: '下一事件结束',
        参与人物: [],
        insert: {},
        update: {},
        delete: {},
      },
    };

    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [endingEvent, nextEvent].map(runtimeKey => ({ runtimeKey, location: eventLocation })),
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue(definitions);
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([nextEvent]);
    vi.mocked(checker.isTimeForEvent).mockImplementation((_time, _definition, eventName) => eventName === nextEvent);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockImplementation((_currentTime, endTime) => endTime.日 === 15);
    vi.mocked(operations.batchStartEvents).mockClear().mockResolvedValue(undefined);
    vi.mocked(operations.batchEndEvents)
      .mockClear()
      .mockImplementation(async eventNames => {
        eventNames.forEach(eventName => {
          delete variables.stat_data.事件系统.进行中事件[eventName];
          variables.stat_data.事件系统.已完成事件[eventName] = 0;
        });
        return true;
      });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?post-event-settlement-recheck-test');

    await vi.waitFor(() => expect(operations.batchStartEvents).toHaveBeenCalledTimes(1));
    expect(operations.batchEndEvents).toHaveBeenCalledTimes(1);
    expect(operations.batchEndEvents).toHaveBeenCalledWith([endingEvent], definitions);
    expect(operations.batchStartEvents).toHaveBeenCalledWith([nextEvent], definitions, {
      currentTime: variables.stat_data.世界信息.时间,
      earlyEventNames: [],
    });
    expect(vi.mocked(operations.batchEndEvents).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(operations.batchStartEvents).mock.invocationCallOrder[0],
    );
  });

  it('普通 CHAT_CHANGED 不做 direct 历史补算，但会 ERA 检查并在状态稳定后通知重封存', async () => {
    const historicalEvent = '射雕测试事件-已有存档历史事件';
    const variables = validVariables();
    variables.stat_data.事件系统 = {
      未发生事件: {},
      进行中事件: {
        [historicalEvent]: { 年: 1000, 月: 1, 日: 2, 时: 0 },
      },
      已完成事件: {},
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: historicalEvent, triggerHour: 1, endHour: 2 }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({
      [historicalEvent]: {
        触发条件: { 类型: '时间', 年: 1000, 月: 1, 日: 1, 时: 0 },
        事件结束时间: { 年: 1000, 月: 1, 日: 2, 时: 0 },
        事件详情: '早已结束的历史事件',
        事件概要: '不应在当前楼层追补',
        参与人物: [],
        insert: { 郭靖: { 状态: '不应应用' } },
        update: {},
        delete: {},
      },
    });
    vi.mocked(checker.isTimeForEvent).mockReturnValue(true);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(true);
    vi.mocked(operations.batchEndEvents).mockImplementation(async () => {
      delete variables.stat_data.事件系统.进行中事件[historicalEvent];
      variables.stat_data.事件系统.已完成事件[historicalEvent] = 0;
      return true;
    });

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?chat-changed-existing-save-no-catch-up-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(eventEmitMock).toHaveBeenCalledWith(
        'wuxia:history-event-state-stable',
        expect.objectContaining({ reason: 'startup-existing-chat' }),
      ),
    );

    variables.stat_data.事件系统.进行中事件 = {
      [historicalEvent]: { 年: 1000, 月: 1, 日: 2, 时: 0 },
    };
    variables.stat_data.事件系统.已完成事件 = {};
    vi.mocked(operations.batchEndEvents).mockClear();
    eventEmitMock.mockClear();

    const chatChangedListener = eventOnMock.mock.calls
      .filter(([name]) => name === tavern_events.CHAT_CHANGED)
      .at(-1)?.[1] as (() => unknown) | undefined;
    expect(chatChangedListener).toBeTypeOf('function');
    await chatChangedListener?.();

    expect(initializeEventListMock).toHaveBeenCalledTimes(2);
    expect(initializeEventListMock).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.objectContaining({ rootBootstrap: false }),
    );
    expect(operations.batchCompleteDebutEvents).not.toHaveBeenCalled();
    expect(operations.batchEndEvents).toHaveBeenCalledWith([historicalEvent], expect.any(Object));
    expect(reconcileWorldEventArchiveMock).not.toHaveBeenCalled();
    expect(eventEmitMock).toHaveBeenCalledWith(
      'wuxia:history-event-state-stable',
      expect.objectContaining({ reason: 'chat-changed' }),
    );
  });

  it('回合屏障会等时间、参与事件结局和差分全部稳定后再结算', async () => {
    const eventName = '射雕测试事件-同轮稳定结算';
    const variables = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & {
        参与事件: Record<
          string,
          {
            结局: string;
            update: Record<string, unknown>;
          }
        >;
      };
    };
    variables.stat_data.事件系统.进行中事件 = {
      [eventName]: { 年: 1199, 月: 8, 日: 15, 时: 12 },
    };
    variables.stat_data.参与事件 = {
      [eventName]: {
        结局: '旧结局',
        update: { 郭靖: { 状态: '旧状态' } },
      },
    };
    getVariablesMock.mockReturnValue(variables);
    initializeEventListMock.mockResolvedValue(undefined);

    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const operations = await import('./era-event-operations.js');
    const definition = {
      事件地点: '大宋/嘉兴府/牛家村',
      触发条件: { 类型: '时间', 年: 1199, 月: 8, 日: 15, 时: 10 },
      事件结束时间: { 年: 1199, 月: 8, 日: 15, 时: 12 },
      事件详情: '测试事件',
      事件概要: '原定结局',
      参与人物: [],
      insert: {},
      update: {},
      delete: {},
    };
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName }],
      indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isEventDiscoverable).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(operations.batchEndEvents).mockResolvedValue(true);

    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?turn-commit-barrier-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));

    vi.mocked(operations.batchEndEvents).mockClear();
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(true);
    let endingObservedAtSettlement = '';
    let updateObservedAtSettlement: Record<string, unknown> = {};
    vi.mocked(operations.batchEndEvents).mockImplementation(async () => {
      endingObservedAtSettlement = variables.stat_data.参与事件[eventName].结局;
      updateObservedAtSettlement = clone(variables.stat_data.参与事件[eventName].update);
      delete variables.stat_data.事件系统.进行中事件[eventName];
      delete variables.stat_data.参与事件[eventName];
      variables.stat_data.事件系统.已完成事件[eventName] = 1;
      return true;
    });

    const findLatestListener = (eventName: string) =>
      eventOnMock.mock.calls.filter(([name]) => name === eventName).at(-1)?.[1] as
        ((detail?: Record<string, unknown>) => unknown) | undefined;
    const lifecycleListener = findLatestListener('wuxia:turn-lifecycle');
    const messageSentListener = findLatestListener(tavern_events.MESSAGE_SENT);
    const writeDoneListener = findLatestListener('era:writeDone');
    const completedListener = findLatestListener('wuxia:turn-completed');
    expect(lifecycleListener).toBeTypeOf('function');
    expect(messageSentListener).toBeTypeOf('function');
    expect(writeDoneListener).toBeTypeOf('function');
    expect(completedListener).toBeTypeOf('function');

    lifecycleListener?.({ phase: 'start', roundId: 'round-barrier-1', chatId: 'test-chat' });
    await messageSentListener?.({});

    variables.stat_data.世界信息.时间 = { 年: 1199, 月: 8, 日: 15, 时: 13 };
    await writeDoneListener?.({
      message_id: 28,
      actions: { resync: true },
    });
    expect(operations.batchEndEvents).not.toHaveBeenCalled();

    variables.stat_data.参与事件[eventName] = {
      结局: '玩家改写后的结局',
      update: { 郭靖: { 状态: '玩家改写后的状态' } },
    };
    await writeDoneListener?.({
      message_id: 28,
      actions: { resync: true },
    });
    expect(operations.batchEndEvents).not.toHaveBeenCalled();

    await completedListener?.({
      messageId: 28,
      chatId: 'test-chat',
      roundId: 'round-barrier-1',
    });

    expect(operations.batchEndEvents).toHaveBeenCalledTimes(1);
    expect(operations.batchEndEvents).toHaveBeenCalledWith([eventName], expect.any(Object));
    expect(endingObservedAtSettlement).toBe('玩家改写后的结局');
    expect(updateObservedAtSettlement).toEqual({ 郭靖: { 状态: '玩家改写后的状态' } });
  });

  it('事件启动提交失败时严格握手返回 failed，不能封存回合', async () => {
    const eventName = '天龙测试-启动未确认';
    const vars = validVariables();
    const condition = { 类型: '时间', 年: 1199, 月: 8, 日: 15, 时: 11 };
    vars.stat_data.事件系统.未发生事件[eventName] = condition;
    getVariablesMock.mockReturnValue(vars);
    initializeEventListMock.mockResolvedValue(undefined);
    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const scheduler = await import('./era-event-scheduler.js');
    const ops = await import('./era-event-operations.js');
    const definition = {
      事件地点: '大宋/嘉兴府/牛家村', 触发条件: condition,
      事件结束时间: { 年: 1199, 月: 8, 日: 15, 时: 15 },
      参与人物: [], insert: {}, update: {}, delete: {},
    };
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [{ runtimeKey: eventName }], indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({ [eventName]: definition });
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    vi.mocked(ops.batchStartEvents).mockResolvedValue(false);
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?strict-start-failure-regression-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([eventName]);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(true);
    const complete = eventOnMock.mock.calls
      .filter(([name]) => name === 'wuxia:turn-completed').at(-1)?.[1] as
      ((detail: { messageId: number; roundId: string; chatId: string }) => Promise<void>);
    await complete({ messageId: 35, roundId: 'start-failure-35', chatId: 'test-chat' });
    expect(ops.batchStartEvents).toHaveBeenCalledWith([eventName], expect.any(Object), expect.any(Object));
    expect(eventEmitMock).toHaveBeenCalledWith('wuxia:turn-events-settled', expect.objectContaining({
      messageId: 35, status: 'failed', error: expect.stringContaining('事件启动'),
    }));
    expect(vars.stat_data.事件系统.未发生事件[eventName]).toEqual(condition);
  });

  it('切换聊天后无屏障的旧回合完成信号会被拒绝', async () => {
    initializeEventListMock.mockResolvedValue(undefined);
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?stale-chat-turn-rejected-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const complete = eventOnMock.mock.calls
      .filter(([name]) => name === 'wuxia:turn-completed').at(-1)?.[1] as
      ((detail: { messageId: number; roundId: string; chatId: string }) => Promise<void>);
    eventEmitMock.mockClear();
    await complete({ messageId: 20, roundId: 'old-round', chatId: 'previous-chat' });
    expect(eventEmitMock.mock.calls.filter(([name]) => name === 'wuxia:turn-events-settled')).toHaveLength(0);
  });

  it('缺少 MK 账本时不凭同楼计数回升盲目补扣', async () => {
    const vars = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & {
        后续事件线索计数: Record<string, number>; 后续事件线索: Record<string, string>;
      };
    };
    vars.stat_data.后续事件线索计数 = { 事件06: 3 };
    vars.stat_data.后续事件线索 = { 事件06: '前往秘洞' };
    getVariablesMock.mockReturnValue(vars);
    initializeEventListMock.mockResolvedValue(undefined);
    // 独立诊断只关注计数；清理此前测试留下的到点事件与清单 mock。
    const loader = await import('./era-event-loader.js');
    const checker = await import('./era-event-checker.js');
    const scheduler = await import('./era-event-scheduler.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [], indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({});
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([]);
    vi.mocked(checker.isTimeForEvent).mockReturnValue(false);
    vi.mocked(checker.isTimeAfterEventEnd).mockReturnValue(false);
    const queue = await import('./era-turn-queue.js');
    const writer = await import('./era-write-helper.js');
    vi.mocked(queue.buildFollowupCounterPlan).mockImplementation((counters, eligibleKeys) => {
      const updates: Record<string, number> = {};
      for (const [key, value] of Object.entries(counters || {})) {
        if (eligibleKeys instanceof Set && !eligibleKeys.has(key)) continue;
        updates[key] = Number(value) - 1;
      }
      return { updates, expiredKeys: [], retainedKeys: [] };
    });
    vi.mocked(writer.writeEraTransaction).mockImplementation(async (operations: any[]) => {
      for (const op of operations) Object.assign(vars.stat_data.后续事件线索计数, op.payload?.后续事件线索计数 || {});
      return true;
    });
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?regeneration-counter-diagnostic-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const find = (name: string) => eventOnMock.mock.calls
      .filter(([eventName]) => eventName === name).at(-1)?.[1] as ((detail: any) => Promise<void>);
    const send = find(tavern_events.MESSAGE_SENT), finish = find('wuxia:turn-completed');
    await send({});
    await finish({ messageId: 41, roundId: 'first-41', chatId: 'test-chat' });
    expect(vars.stat_data.后续事件线索计数.事件06).toBe(2);
    expect(writer.writeEraTransaction).toHaveBeenCalledTimes(1);
    // 模拟计数回升，但没有旧 MK 或编辑日志作为回滚证据。
    vars.stat_data.后续事件线索计数.事件06 = 3;
    await send({});
    await finish({ messageId: 41, roundId: 'regenerated-41', chatId: 'test-chat' });
    expect(vars.stat_data.后续事件线索计数.事件06).toBe(3);
    expect(writer.writeEraTransaction).toHaveBeenCalledTimes(1);
  });


  it('本轮新建线索即使没有 MESSAGE_SENT 也保持初始计数', async () => {
    const vars = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & { 后续事件线索计数: Record<string, number> };
    };
    vars.stat_data.后续事件线索计数 = {};
    getVariablesMock.mockReturnValue(vars);
    initializeEventListMock.mockResolvedValue(undefined);
    const loader = await import('./era-event-loader.js');
    const scheduler = await import('./era-event-scheduler.js');
    const queue = await import('./era-turn-queue.js');
    const writer = await import('./era-write-helper.js');
    const actualQueue = await vi.importActual<typeof import('./era-turn-queue.js')>('./era-turn-queue.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [], indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({});
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([]);
    vi.mocked(queue.buildFollowupCounterPlan).mockImplementation(actualQueue.buildFollowupCounterPlan);
    vi.mocked(writer.writeEraTransaction).mockReset().mockResolvedValue(true);
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?turn-fresh-followup-counter-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const find = (name: string) => eventOnMock.mock.calls
      .filter(([eventName]) => eventName === name).at(-1)?.[1] as ((detail: any) => Promise<void>);
    find('wuxia:turn-lifecycle')({ phase: 'start', roundId: 'fresh-95', chatId: 'test-chat' });
    vars.stat_data.后续事件线索计数 = { 新线索: 3 };
    await find('wuxia:turn-completed')({ messageId: 95, roundId: 'fresh-95', chatId: 'test-chat' });
    expect(queue.buildFollowupCounterPlan).toHaveBeenCalledWith({ 新线索: 3 }, new Set());
    expect(vars.stat_data.后续事件线索计数.新线索).toBe(3);
    expect(writer.writeEraTransaction).not.toHaveBeenCalled();
    expect(eventEmitMock).toHaveBeenCalledWith('wuxia:turn-events-settled',
      expect.objectContaining({ messageId: 95, status: 'success' }));
  });

  it('迟到 MESSAGE_SENT 不覆盖初始快照，旧线索扣减且新线索保留', async () => {
    const vars = validVariables() as ReturnType<typeof validVariables> & {
      stat_data: ReturnType<typeof validVariables>['stat_data'] & { 后续事件线索计数: Record<string, number> };
    };
    vars.stat_data.后续事件线索计数 = { 旧线索: 3 };
    getVariablesMock.mockReturnValue(vars);
    initializeEventListMock.mockResolvedValue(undefined);
    const loader = await import('./era-event-loader.js');
    const scheduler = await import('./era-event-scheduler.js');
    const queue = await import('./era-turn-queue.js');
    const writer = await import('./era-write-helper.js');
    const actualQueue = await vi.importActual<typeof import('./era-turn-queue.js')>('./era-turn-queue.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({
      events: [], indexes: { byTrigger: [], byDiscovery: [] },
    } as never);
    vi.mocked(loader.loadEventDefinitions).mockResolvedValue({});
    vi.mocked(scheduler.getManifestEventCandidateKeys).mockReturnValue([]);
    vi.mocked(queue.buildFollowupCounterPlan).mockImplementation(actualQueue.buildFollowupCounterPlan);
    vi.mocked(writer.writeEraTransaction).mockReset().mockImplementation(async (operations: any[]) => {
      for (const op of operations) Object.assign(vars.stat_data.后续事件线索计数, op.payload?.后续事件线索计数 || {});
      return true;
    });
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?turn-old-followup-counter-test');
    await vi.waitFor(() => expect(initializeEventListMock).toHaveBeenCalledTimes(1));
    const find = (name: string) => eventOnMock.mock.calls
      .filter(([eventName]) => eventName === name).at(-1)?.[1] as ((detail: any) => Promise<void>);
    find('wuxia:turn-lifecycle')({ phase: 'start', roundId: 'old-97', chatId: 'test-chat' });
    vars.stat_data.后续事件线索计数.新线索 = 3;
    await find(tavern_events.MESSAGE_SENT)({});
    await find('wuxia:turn-completed')({ messageId: 97, roundId: 'old-97', chatId: 'test-chat' });
    // 测试写入 mock 会原地改动传入的计数字典，所以这里只核对资格集合和新线索。
    expect(queue.buildFollowupCounterPlan).toHaveBeenCalledWith(
      expect.objectContaining({ 新线索: 3 }), new Set(['旧线索']),
    );
    expect(vars.stat_data.后续事件线索计数).toEqual({ 旧线索: 2, 新线索: 3 });
    expect(writer.writeEraTransaction).toHaveBeenCalledTimes(1);
  });

  async function startSettlementFixture() {
    const vars = {
      ...validVariables(),
      ERAMetaData: { SelectedMks: [] as string[], EditLogs: {} as Record<string, unknown[]> },
    };
    const counters: Record<string, number> = { 旧线索: 3 };
    Object.assign(vars.stat_data, { 后续事件线索计数: counters });
    getVariablesMock.mockReturnValue(vars);
    vi.mocked(getChatMessages).mockReturnValue([]);
    const loader = await import('./era-event-loader.js');
    vi.mocked(loader.loadEventManifest).mockResolvedValue({ events: [] } as never);
    const ops = await import('./era-event-operations.js');
    vi.mocked(ops.cleanupFollowupCluesForActiveParticipation).mockReset();
    const queue = await import('./era-turn-queue.js');
    const actual = await vi.importActual<typeof queue>('./era-turn-queue.js');
    vi.mocked(queue.createSerialTaskQueue).mockImplementation(actual.createSerialTaskQueue);
    vi.mocked(queue.buildFollowupCounterPlan).mockImplementation(actual.buildFollowupCounterPlan);
    const writer = await import('./era-write-helper.js');
    const write = vi.mocked(writer.writeEraTransaction).mockReset().mockImplementation(async operations => {
      Object.assign(counters, operations[0].payload.后续事件线索计数);
      return true;
    });
    // @ts-expect-error 测试用模块 query
    await import('./era-main.js?serial-settlement-fixture');
    await vi.waitFor(() => expect(eventOnMock.mock.calls.some(([n]) => n === 'wuxia:turn-completed')).toBe(true));
    const identity = { messageId: 7, roundId: 'round-7', chatId: 'test-chat' };
    const start = () => eventEmit('wuxia:turn-lifecycle', { ...identity, phase: 'start' });
    const finish = () => eventEmit('wuxia:turn-completed', identity);
    const statuses = () => eventEmitMock.mock.calls.filter(([n]) => n === 'wuxia:turn-events-settled')
      .map(([, detail]) => (detail as {status: string}).status);
    return { vars, counters, ops, write, identity, start, finish, statuses };
  }

  it('无刷新建楼须同步并回读 MK，只有回执不能放行', async () => {
    const { vars, start, finish, statuses, write } = await startSettlementFixture();
    const writer = await import('./era-write-helper.js');
    const sync = vi.mocked(writer.waitForManualSyncWriteDone).mockResolvedValue(true);
    await start();
    const msg = { message_id: 7, swipe_id: 0, swipes: ['短正文'] };
    vi.mocked(getChatMessages).mockReturnValue([msg] as never);
    await finish();
    expect(statuses()).toEqual(['failed']);
    expect(write).not.toHaveBeenCalled();
    sync.mockImplementationOnce(async () => {
      msg.swipes[0] = '<era_data>{"era-message-key"="fresh"}</era_data>短正文';
      vars.ERAMetaData.SelectedMks[7] = 'fresh';
      return true;
    });
    await finish();
    expect(statuses()).toEqual(['failed', 'success']);
  });

  it('前端等待函数收到后端失败后拒绝封存，核对落库再确认时不重复扣减', async () => {
    const { completeTurnEventsAndWait } = await import('../shared/turnEventSettlement');
    const { start, identity, counters, write, statuses } = await startSettlementFixture();
    write.mockImplementationOnce(async () => {
      counters.旧线索 = 2;
      return false;
    });
    await start();
    await expect(completeTurnEventsAndWait(identity, 1000)).rejects.toThrow('后续线索计数事务未确认');
    await expect(completeTurnEventsAndWait(identity, 1000)).resolves.toBeUndefined();
    expect(statuses()).toEqual(['failed', 'success']);
    expect(write).toHaveBeenCalledTimes(1);
    expect(counters.旧线索).toBe(2);
  });

  it('原事务部分落库时先核对，成功后只补封存且不再扫描或扣减', async () => {
    const { start, finish, write, counters, statuses, ops } = await startSettlementFixture();
    const { captureTaskGuard } = await import('./era-task-context.js');
    const recheck = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    write.mockImplementationOnce(async () => {
      counters.旧线索 = 2;
      const guard = captureTaskGuard() as (() => void) & { settlementEvidence: Record<string, unknown> };
      guard.settlementEvidence.pending = { transactionId: 'original', recheck };
      return false;
    });
    await start();
    await finish();
    await finish();
    expect(statuses()).toEqual(['failed', 'failed']);
    expect(ops.cleanupFollowupCluesForActiveParticipation).toHaveBeenCalledTimes(1);
    await finish();
    await finish();
    expect(statuses()).toEqual(['failed', 'failed', 'success', 'success']);
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(ops.cleanupFollowupCluesForActiveParticipation).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(counters.旧线索).toBe(2);
  });

  it('前端同时等待同一回合时，后端只执行一次计数事务', async () => {
    const { completeTurnEventsAndWait } = await import('../shared/turnEventSettlement');
    const { start, identity, counters, write } = await startSettlementFixture();
    await start();
    await Promise.all([completeTurnEventsAndWait(identity, 1000), completeTurnEventsAndWait(identity, 1000)]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(counters.旧线索).toBe(2);
  });

  it.each([99, 100, 101])('结算期间延迟 %i ms 的写入尾随清理先于稳定应答', async delay => {
    const { start, finish, ops, write, counters, statuses } = await startSettlementFixture();
    vi.useFakeTimers();
    await start();
    write.mockImplementationOnce(async () => {
      counters.旧线索 = 2;
      await eventEmit('era:writeDone', { actions: { apply: true } });
      await vi.advanceTimersByTimeAsync(delay);
      expect(statuses()).toEqual([]);
      expect(ops.cleanupFollowupCluesForActiveParticipation).toHaveBeenCalledTimes(1);
      return true;
    });
    await Promise.all([finish(), finish()]);
    expect(statuses()).toEqual(['success', 'success']);
    await vi.advanceTimersByTimeAsync(200);
    expect(ops.cleanupFollowupCluesForActiveParticipation).toHaveBeenCalledTimes(2);
    await finish();
    expect(statuses()).toEqual(['success', 'success', 'success']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('尾随清理失败后重试同轮不重复扣减', async () => {
    const { start, finish, ops, write, counters, statuses } = await startSettlementFixture();
    await start();
    write.mockImplementationOnce(async () => {
      counters.旧线索 = 2;
      vi.mocked(ops.cleanupFollowupCluesForActiveParticipation).mockRejectedValueOnce(new Error('清理失败'));
      await eventEmit('era:writeDone', {});
      return true;
    });
    await finish();
    await finish();
    expect(statuses()).toEqual(['failed', 'success']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('反馈循环耗尽共同预算后明确失败', async () => {
    const { start, finish, ops, statuses } = await startSettlementFixture();
    await start();
    vi.mocked(ops.cleanupFollowupCluesForActiveParticipation).mockImplementation(async () => {
      await eventEmit('era:writeDone', {});
      return 0;
    });
    await finish();
    expect(statuses()).toEqual(['failed']);
    expect(ops.cleanupFollowupCluesForActiveParticipation).toHaveBeenCalledTimes(8);
  });

  it('明确未执行时仅在再次收到完成请求后重试一次', async () => {
    const { start, finish, write, counters, statuses } = await startSettlementFixture();
    const writer = await import('./era-write-helper.js');
    vi.mocked(writer.writeEraTransactionResult).mockResolvedValueOnce({ status: 'failed' });
    await start();
    await finish();
    expect(write).not.toHaveBeenCalled();
    await finish();
    expect(statuses()).toEqual(['failed', 'success']);
    expect(write).toHaveBeenCalledTimes(1);
    expect(counters.旧线索).toBe(2);
  });

  it('回执丢失时先核对已扣减结果，不重发计数事务', async () => {
    const { start, finish, write, counters, statuses } = await startSettlementFixture();
    await start();
    write.mockImplementationOnce(async () => { counters.旧线索 = 2; return false; });
    await finish();
    await finish();
    expect(statuses()).toEqual(['failed', 'success']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('同楼原位重生成只补扣已回滚的旧线索，切回旧版不重复扣', async ({ onTestFinished }) => {
    const { start, finish, write, vars, counters, statuses, identity } = await startSettlementFixture();
    const meta = vars.ERAMetaData;
    const select = (mk: string) => {
      meta.SelectedMks[7] = mk;
      vi.mocked(getChatMessages).mockReturnValue([{
        message_id: 7, swipe_id: 0, message: `<era_data>{"era-message-key"="${mk}"}</era_data>`,
      }] as never);
    };
    onTestFinished(() => { vi.mocked(getChatMessages).mockReturnValue([]); });
    const debit = { op: 'update', path: '后续事件线索计数.旧线索', value_old: 3, value_new: 2 };
    await start();
    select('old');
    meta.EditLogs.old = [debit];
    await finish();
    expect(counters.旧线索).toBe(2);
    identity.roundId = 'regenerated';
    await start();
    select('new');
    meta.EditLogs.new = [];
    Object.assign(counters, { 旧线索: 3, 新线索: 3 });
    await finish();
    expect(counters).toEqual({ 旧线索: 2, 新线索: 3 });
    meta.EditLogs.new = [debit];
    identity.roundId = 'restored';
    await start();
    select('old');
    await finish();
    expect(statuses()).toEqual(['success', 'success', 'success']);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('旧任务等待期间 A→B→A，迟到结果不确认原回合', async () => {
    const { start, finish, write, statuses } = await startSettlementFixture();
    await start();
    let release!: () => void;
    write.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true); }));
    const done = finish();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('B');
    const change = eventEmit(tavern_events.CHAT_CHANGED);
    vi.mocked(SillyTavern.getCurrentChatId).mockReturnValue('test-chat');
    const back = eventEmit(tavern_events.CHAT_CHANGED);
    release();
    await Promise.all([done, change, back]);
    expect(statuses()).toEqual([]);
  });

});
