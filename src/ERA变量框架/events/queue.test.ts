import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(), merge: vi.fn(), diagnosticError: vi.fn(), finish: vi.fn(),
}));
vi.mock('./dispatcher', () => ({ dispatchAndExecuteTask: mocks.dispatch }));
vi.mock('./merger', () => ({
  EVENT_DEBOUNCE_MAP: new Map(),
  getEventGroup: () => 'WRITE',
  mergeEventBatch: mocks.merge,
}));
vi.mock('../utils/log', () => ({ Logger: class {
  log = vi.fn(); debug = vi.fn(); error = vi.fn();
} }));
vi.mock('../utils/diagnostics', () => ({
  createEraDiagnosticId: vi.fn(() => 'id'),
  recordEraDiagnostic: vi.fn(), recordEraDiagnosticError: mocks.diagnosticError,
  startEraDiagnosticWatchdog: vi.fn(() => mocks.finish), updateEraDiagnosticState: vi.fn(),
}));

describe('ERA 事件队列异常恢复', () => {
  beforeEach(() => {
    vi.resetModules(); vi.useFakeTimers(); vi.clearAllMocks();
    mocks.merge.mockImplementation(jobs => jobs);
    mocks.dispatch.mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it.each([0, 1])('第 %i 项执行失败后继续执行剩余任务，且新请求可入队', async failingIndex => {
    mocks.dispatch.mockImplementationOnce(failingIndex === 0 ? () => { throw Error('failed'); } : () => null);
    if (failingIndex === 1) mocks.dispatch.mockImplementationOnce(() => { throw Error('failed'); });
    const { pushToQueue } = await import('./queue');
    pushToQueue('first'); pushToQueue('middle'); pushToQueue('last');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch.mock.calls.map(([job]) => job.type)).toEqual(['first', 'middle', 'last']);
    expect(mocks.diagnosticError).toHaveBeenCalledWith('events-queue', 'task-failed', expect.any(Error), expect.anything(), 'id');
    pushToQueue('later');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch.mock.calls.map(([job]) => job.type)).toEqual(['first', 'middle', 'last', 'later']);
  });

  it('合并失败后隔离错误项并按顺序执行其余任务', async () => {
    mocks.merge.mockImplementationOnce(() => { throw Error('merge'); });
    mocks.merge.mockImplementationOnce(() => { throw Error('bad item'); });
    const { pushToQueue } = await import('./queue');
    pushToQueue('first'); pushToQueue('second');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch.mock.calls.map(([job]) => job.type)).toEqual(['second']);
    expect(mocks.diagnosticError).toHaveBeenCalledTimes(1);
    pushToQueue('later');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
    expect(mocks.finish).toHaveBeenCalled();
  });

  it('防抖期间上下文失效时拒绝旧任务并处理新任务', async () => {
    const { pushToQueue } = await import('./queue');
    const { invalidateWriteContext } = await import('../utils/writeContext');
    pushToQueue('old');
    invalidateWriteContext();
    pushToQueue('new');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch.mock.calls.map(([job]) => job.type)).toEqual(['new']);
  });

  it('收尾 watchdog 抛错也会释放锁，让后续请求执行', async () => {
    mocks.finish.mockImplementationOnce(() => { throw Error('watchdog'); });
    const { pushToQueue } = await import('./queue');
    pushToQueue('first');
    await vi.advanceTimersByTimeAsync(300);
    pushToQueue('later');
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.dispatch.mock.calls.map(([job]) => job.type)).toEqual(['first', 'later']);
  });
});
