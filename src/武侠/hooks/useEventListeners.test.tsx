import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_VARIABLE_WRITE_DONE_EVENT,
  ERA_VARIABLE_WRITE_DONE_EVENT,
} from '../../shared/directVariableWrite';
import { eventOnMock } from '../test/setup';

const {
  readGameDataPureMock,
  scheduleGameDataCompletionMock,
  getLastMessageContentMock,
  parseOptionsMock,
} = vi.hoisted(() => ({
  readGameDataPureMock: vi.fn(() => ({ stats: { cultivation: 100 } })),
  scheduleGameDataCompletionMock: vi.fn(),
  getLastMessageContentMock: vi.fn(() => '正文\n[A]选项'),
  parseOptionsMock: vi.fn(() => ['选项']),
}));

vi.mock('../utils/variableReader', () => ({
  readGameDataPure: readGameDataPureMock,
  scheduleGameDataCompletion: scheduleGameDataCompletionMock,
  getLastMessageContent: getLastMessageContentMock,
  parseOptions: parseOptionsMock,
}));

import { useEventListeners } from './useEventListeners';

const getSillyTavernMock = () => globalThis as typeof globalThis & {
  SillyTavern: {
    getCurrentChatId: ReturnType<typeof vi.fn>;
  };
};

const emitMockEvent = (eventName: string, ...args: unknown[]) =>
  (eventEmit as unknown as (name: string, ...payload: unknown[]) => Promise<void>)(eventName, ...args);

describe('useEventListeners', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    eventOnMock.mockClear();
    readGameDataPureMock.mockClear();
    scheduleGameDataCompletionMock.mockClear();
    getLastMessageContentMock.mockClear();
    parseOptionsMock.mockClear();
    getSillyTavernMock().SillyTavern.getCurrentChatId.mockReturnValue('test-chat');
  });

  it('注册并注销全部全局监听器', () => {
    const { unmount } = renderHook(() =>
      useEventListeners({
        updateGameState: vi.fn(),
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
      }),
    );

    expect(eventOnMock.mock.calls.map(([eventName]) => eventName)).toEqual([
      tavern_events.MESSAGE_SENT,
      tavern_events.MESSAGE_RECEIVED,
      tavern_events.MESSAGE_SWIPED,
      tavern_events.MESSAGE_UPDATED,
        tavern_events.CHAT_CHANGED,
        'wuxia:turn-lifecycle',
        'wuxia:turn-events-settled',
        'wuxia:event-admission-confirmed',
        'era:writeDone',
        DIRECT_VARIABLE_WRITE_DONE_EVENT,
        ERA_VARIABLE_WRITE_DONE_EVENT,
      ]);

    const stopMocks = eventOnMock.mock.results.map(result => result.value.stop as ReturnType<typeof vi.fn>);
    unmount();

    for (const stopMock of stopMocks) {
      expect(stopMock).toHaveBeenCalledTimes(1);
    }
  });

  it('ERA、direct 和消息边界都会调度刷新与补全', async () => {
    const updateGameState = vi.fn();
    const setCurrentMaintext = vi.fn();
    const setCurrentOptions = vi.fn();
    const onEraWriteDone = vi.fn();
    const onDirectVariableWriteDone = vi.fn();
    const onEraVariableWriteDone = vi.fn();
    const onMessageBoundary = vi.fn();

    renderHook(() =>
      useEventListeners({
        updateGameState,
        setCurrentMaintext,
        setCurrentOptions,
        onEraWriteDone,
        onDirectVariableWriteDone,
        onEraVariableWriteDone,
        onMessageBoundary,
      }),
    );

    await act(async () => {
      await emitMockEvent('era:writeDone', { actions: { apiWrite: true } });
      vi.advanceTimersByTime(60);
    });
    expect(onEraWriteDone).toHaveBeenCalledTimes(1);
    expect(scheduleGameDataCompletionMock).toHaveBeenCalledWith('era-write-done', { fullScan: true });

    await act(async () => {
      await emitMockEvent(DIRECT_VARIABLE_WRITE_DONE_EVENT, {
        version: 1,
        writeId: 'direct-1',
        source: 'event-script',
        operation: 'update',
        reason: 'event-script-write',
      });
      vi.advanceTimersByTime(60);
    });
    expect(onDirectVariableWriteDone).toHaveBeenCalledTimes(1);
    expect(scheduleGameDataCompletionMock).toHaveBeenCalledWith('direct-write-done', { fullScan: true });

    await act(async () => {
      await emitMockEvent(ERA_VARIABLE_WRITE_DONE_EVENT, {
        version: 1,
        writeId: 'era-1',
        source: 'frontend',
        operation: 'update',
        reason: 'summary-write',
        eventName: 'era:updateByObject',
        message_id: 12,
        actions: { apiWrite: true },
      });
      vi.advanceTimersByTime(60);
    });
    expect(onEraVariableWriteDone).toHaveBeenCalledTimes(1);
    expect(scheduleGameDataCompletionMock).toHaveBeenCalledWith('era-variable-write-done', { fullScan: true });

    await act(async () => {
      await emitMockEvent(String(tavern_events.MESSAGE_RECEIVED), 12);
      vi.advanceTimersByTime(1);
    });
    expect(onMessageBoundary).toHaveBeenCalledWith(12, 'received');
    expect(scheduleGameDataCompletionMock).toHaveBeenCalledWith('message-boundary', { fullScan: true });
    expect(readGameDataPureMock).toHaveBeenCalled();
    expect(updateGameState).toHaveBeenCalledWith({ stats: { cultivation: 100 } });
    expect(setCurrentMaintext).toHaveBeenCalledWith('正文\n[A]选项');
    expect(setCurrentOptions).toHaveBeenCalledWith(['选项']);
  });

  it('消息边界会区分 swipe 与普通更新来源', async () => {
    const onMessageBoundary = vi.fn();

    renderHook(() =>
      useEventListeners({
        updateGameState: vi.fn(),
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
        onMessageBoundary,
      }),
    );

    await act(async () => {
      await emitMockEvent(String(tavern_events.MESSAGE_SWIPED), 21);
      await emitMockEvent(String(tavern_events.MESSAGE_UPDATED), 21);
    });

    expect(onMessageBoundary).toHaveBeenNthCalledWith(1, 21, 'swiped');
    expect(onMessageBoundary).toHaveBeenNthCalledWith(2, 21, 'updated');
  });

  it('纯事件状态直接写入只刷新投影，不触发 fullScan', async () => {
    renderHook(() =>
      useEventListeners({
        updateGameState: vi.fn(),
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
      }),
    );

    await act(async () => {
      await emitMockEvent(DIRECT_VARIABLE_WRITE_DONE_EVENT, {
        version: 1,
        writeId: 'event-state-1',
        source: 'event-script',
        operation: 'update',
        reason: 'event-state-write',
        refreshHint: 'event-state',
      });
      vi.advanceTimersByTime(60);
    });

    expect(scheduleGameDataCompletionMock).not.toHaveBeenCalled();
    expect(readGameDataPureMock).toHaveBeenCalledTimes(1);
  });

  it('新地点的变量写入先暂存投影，事件结算确认后才一次性刷新卷轴', async () => {
    const updateGameState = vi.fn();
    renderHook(() => useEventListeners({
      updateGameState,
      setCurrentMaintext: vi.fn(),
      setCurrentOptions: vi.fn(),
    }));

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'start', roundId: 'admission-round-1', chatId: 'test-chat',
      });
      await emitMockEvent(ERA_VARIABLE_WRITE_DONE_EVENT, {
        version: 1, writeId: 'move', source: 'variable-model', operation: 'update',
        reason: 'player-move', refreshHint: 'full',
      });
      vi.advanceTimersByTime(100);
    });
    expect(updateGameState).not.toHaveBeenCalled();
    expect(readGameDataPureMock).not.toHaveBeenCalled();

    await act(async () => {
      await emitMockEvent('wuxia:turn-events-settled', {
        roundId: 'other-round', chatId: 'test-chat', status: 'success',
      });
      vi.advanceTimersByTime(1);
    });
    expect(updateGameState).not.toHaveBeenCalled();

    await act(async () => {
      await emitMockEvent('wuxia:turn-events-settled', {
        roundId: 'admission-round-1', chatId: 'test-chat', status: 'success',
      });
      vi.advanceTimersByTime(1);
    });
    expect(readGameDataPureMock).toHaveBeenCalledTimes(1);
    expect(updateGameState).toHaveBeenCalledTimes(1);
  });

  it('事件事务回读确认信号立即投影，再显示入场通知，无须等待尾随事件检查', async () => {
    const updateGameState = vi.fn();
    renderHook(() => useEventListeners({
      updateGameState,
      setCurrentMaintext: vi.fn(),
      setCurrentOptions: vi.fn(),
    }));

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'start', roundId: 'admission-round-2', chatId: 'test-chat',
      });
      await emitMockEvent(ERA_VARIABLE_WRITE_DONE_EVENT, {
        version: 1, writeId: 'moved', source: 'variable-model', operation: 'update',
        reason: 'player-location-change', refreshHint: 'full',
      });
      vi.advanceTimersByTime(60);
    });
    expect(updateGameState).not.toHaveBeenCalled();

    await act(async () => {
      await emitMockEvent('wuxia:event-admission-confirmed', {
        eventNames: ['天龙第二回06-入秘洞'],
      });
    });
    expect(updateGameState).toHaveBeenCalledTimes(1);
    expect(readGameDataPureMock).toHaveBeenCalledTimes(1);
  });

  it('重新生成失败/取消时，回合结束信号释放被缓冲的 UI 刷新', async () => {
    const updateGameState = vi.fn();
    renderHook(() => useEventListeners({
      updateGameState,
      setCurrentMaintext: vi.fn(),
      setCurrentOptions: vi.fn(),
    }));

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'start', roundId: 'regenerate-1', chatId: 'test-chat',
      });
      await emitMockEvent('era:writeDone', { actions: { resync: true } });
      vi.advanceTimersByTime(60);
    });
    expect(updateGameState).not.toHaveBeenCalled();

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'finish', roundId: 'regenerate-1', chatId: 'test-chat',
      });
      vi.advanceTimersByTime(60);
    });
    expect(updateGameState).toHaveBeenCalledTimes(1);
  });

  it('同一 ERA 写入的 raw 与 sourced 完成通知只执行一次 fullScan', async () => {
    renderHook(() =>
      useEventListeners({
        updateGameState: vi.fn(),
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
      }),
    );

    await act(async () => {
      await emitMockEvent('era:writeDone', {
        message_id: 88,
        actions: { apiWrite: true },
      });
      await emitMockEvent(ERA_VARIABLE_WRITE_DONE_EVENT, {
        version: 1,
        writeId: 'era-88',
        source: 'frontend',
        operation: 'update',
        reason: 'same-write',
        eventName: 'era:updateByObject',
        message_id: 88,
        actions: { apiWrite: true },
        refreshHint: 'full',
      });
      vi.advanceTimersByTime(60);
    });

    expect(scheduleGameDataCompletionMock).toHaveBeenCalledTimes(1);
    expect(scheduleGameDataCompletionMock).toHaveBeenCalledWith('era-variable-write-done', { fullScan: true });
  });

  it('同聊天的 CHAT_CHANGED 只刷新，不清空当前回合追踪', async () => {
    const updateGameState = vi.fn();
    const setCurrentMaintext = vi.fn();
    const setCurrentOptions = vi.fn();
    const onChatChanged = vi.fn();

    renderHook(() =>
      useEventListeners({
        updateGameState,
        setCurrentMaintext,
        setCurrentOptions,
        onChatChanged,
      }),
    );

    await act(async () => {
      await emitMockEvent(String(tavern_events.CHAT_CHANGED), 'test-chat');
      vi.advanceTimersByTime(1);
    });

    expect(onChatChanged).not.toHaveBeenCalled();
    expect(updateGameState).toHaveBeenCalledWith({ stats: { cultivation: 100 } });
    expect(setCurrentMaintext).toHaveBeenCalledWith('正文\n[A]选项');
    expect(setCurrentOptions).toHaveBeenCalledWith(['选项']);
  });

  it('历史分叉切换到新聊天立即解除旧回合缓冲，迟到确认不能污染新聊天', async () => {
    const updateGameState = vi.fn();
    const onChatChanged = vi.fn();
    renderHook(() => useEventListeners({
      updateGameState,
      setCurrentMaintext: vi.fn(),
      setCurrentOptions: vi.fn(),
      onChatChanged,
    }));

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'start', roundId: 'old-branch-round', chatId: 'test-chat',
      });
      await emitMockEvent('era:writeDone', { actions: { apiWrite: true } });
      vi.advanceTimersByTime(60);
    });
    expect(updateGameState).not.toHaveBeenCalled();

    getSillyTavernMock().SillyTavern.getCurrentChatId.mockReturnValue('branched-chat');
    await act(async () => {
      await emitMockEvent(String(tavern_events.CHAT_CHANGED), 'branched-chat');
      vi.advanceTimersByTime(60);
    });
    expect(onChatChanged).toHaveBeenCalledTimes(1);
    expect(updateGameState).toHaveBeenCalledTimes(1);

    await act(async () => {
      await emitMockEvent('wuxia:turn-events-settled', {
        roundId: 'old-branch-round', chatId: 'test-chat', status: 'success',
      });
      vi.advanceTimersByTime(10);
    });
    expect(updateGameState).toHaveBeenCalledTimes(1);
  });

  it('聊天 ID 真的变化时才清空当前回合追踪', async () => {
    const onChatChanged = vi.fn();

    renderHook(() =>
      useEventListeners({
        updateGameState: vi.fn(),
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
        onChatChanged,
      }),
    );

    getSillyTavernMock().SillyTavern.getCurrentChatId.mockReturnValue('next-chat');

    await act(async () => {
      await emitMockEvent(String(tavern_events.CHAT_CHANGED), 'next-chat');
      vi.advanceTimersByTime(1);
    });

    expect(onChatChanged).toHaveBeenCalledTimes(1);
  });

  it('父组件重渲染更换回调引用时不重绑监听器，也不丢失进行中的活跃回合', async () => {
    const firstSettled = vi.fn();
    const secondSettled = vi.fn();
    const updateGameState = vi.fn();
    const { rerender } = renderHook(
      ({ onSettled }) =>
        useEventListeners({
          updateGameState,
          setCurrentMaintext: vi.fn(),
          setCurrentOptions: vi.fn(),
          onEventRoundSettled: onSettled,
        }),
      { initialProps: { onSettled: firstSettled } },
    );

    const initialRegisterCount = eventOnMock.mock.calls.length;

    await act(async () => {
      await emitMockEvent('wuxia:turn-lifecycle', {
        phase: 'start',
        roundId: 'round-survives-rerender',
        chatId: 'test-chat',
      });
    });

    rerender({ onSettled: secondSettled });
    expect(eventOnMock.mock.calls.length).toBe(initialRegisterCount);

    await act(async () => {
      await emitMockEvent('wuxia:turn-events-settled', {
        roundId: 'round-survives-rerender',
        chatId: 'test-chat',
        messageId: 12,
        status: 'failed',
        error: '后续线索计数事务未确认',
      });
      vi.advanceTimersByTime(10);
    });

    expect(firstSettled).not.toHaveBeenCalled();
    expect(secondSettled).toHaveBeenCalledTimes(1);
    expect(secondSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        roundId: 'round-survives-rerender',
        status: 'failed',
        error: '后续线索计数事务未确认',
      }),
    );
    expect(updateGameState).toHaveBeenCalledTimes(1);
  });

  it('忽略非当前聊天的 event-admission-confirmed 迟到通知', async () => {
    const updateGameState = vi.fn();
    renderHook(() =>
      useEventListeners({
        updateGameState,
        setCurrentMaintext: vi.fn(),
        setCurrentOptions: vi.fn(),
      }),
    );

    await act(async () => {
      await emitMockEvent('wuxia:event-admission-confirmed', { chatId: 'other-chat' });
    });

    expect(updateGameState).not.toHaveBeenCalled();
  });
});
