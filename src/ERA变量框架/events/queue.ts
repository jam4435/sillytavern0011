/**
 * @file ERA 变量框架 - 事件队列与总调度模块
 * @description
 * 该模块是 ERA 框架的“神经中枢”。它通过一个事件队列机制，将所有事件的接收、
 * 合并、分发和执行流程化，从根本上解决了并发和状态竞争问题。
 *
 * **工作原理**:
 * 1. **事件入队**: 所有事件（来自酒馆或 API）都被封装成 `EventJob` 对象，推入 `eventQueue`。
 * 2. **单线程处理**: `processQueue` 函数使用 `isProcessing` 锁确保同一时间只有一个处理循环在运行。
 * 3. **防抖与批处理**: 在处理前会进行短暂防抖，以收集短时间内连续触发的多个事件，形成一个“批次”。
 * 4. **委托合并**: 将整个批次交由 `event_merger.ts` 模块进行智能合并（对冲、覆盖）。
 * 5. **委托执行**: 循环遍历合并后的任务，将每个任务委托给 `task_dispatcher.ts` 模块进行独立、原子的执行。
 * 6. **状态传递**: 在不同任务的执行之间，传递和更新必要的上下文状态（如 `mkToIgnore` 和 `consecutiveMkState`）。
 */

'use strict';

import { Logger } from '../utils/log';
import {
  createEraDiagnosticId,
  recordEraDiagnostic,
  recordEraDiagnosticError,
  startEraDiagnosticWatchdog,
  updateEraDiagnosticState,
} from '../utils/diagnostics';
import { dispatchAndExecuteTask, IgnoreRule } from './dispatcher';
import { EVENT_DEBOUNCE_MAP, EventJob, getEventGroup, mergeEventBatch } from './merger';
import { captureWriteContext, getWriteTargetVersion, isWriteContextCurrent } from '../utils/writeContext';
import { findLastAiMessage, getMessageContent } from '../utils/message';

const logger = new Logger('events-queue');

/**
 * @const {EventJob[]} eventQueue
 * @description 事件队列，存储所有待处理的事件任务。
 */
const eventQueue: EventJob[] = [];

/**
 * @let {boolean} isProcessing
 * @description 处理器锁。为 true 时表示 `processQueue` 正在运行，防止重入。
 */
let isProcessing = false;
let isWaiting = false;
let unlockSignal: (() => void) | null = null;

/**
 * **【事件入口】**
 * 将一个事件推入队列，并尝试启动或排队等待处理器。
 * @param {string} type - 事件类型 (e.g., `tavern_events.MESSAGE_DELETED`)。
 * @param {any} [detail] - 事件附带的数据。
 */
export function pushToQueue(type: string, detail?: any) {
  const diagnosticId = createEraDiagnosticId('era-event');
  logger.debug('pushToQueue', `接收到事件: ${type}，已推入队列。`, { detail });
  let apiTarget: EventJob['apiTarget'];
  if (getEventGroup(type) === 'API') {
    try {
      const targetId = detail?.targetMessageId;
      const message = Number.isInteger(targetId)
        ? getChatMessages(targetId, { role: 'assistant', include_swipes: true })?.find(item => item.message_id === targetId)
        : findLastAiMessage();
      apiTarget = message && Number.isInteger(message.message_id)
        ? { messageId: message.message_id, swipeId: Number(message.swipe_id ?? 0), version: getWriteTargetVersion(getMessageContent(message)) }
        : null;
    } catch {
      apiTarget = null;
    }
  }
  eventQueue.push({ type, detail, timestamp: Date.now(), diagnosticId, writeContext: captureWriteContext(), apiTarget });
  updateEraDiagnosticState('queue', {
    isProcessing,
    isWaiting,
    length: eventQueue.length,
    headType: eventQueue[0]?.type ?? null,
    headDiagnosticId: eventQueue[0]?.diagnosticId ?? null,
  });
  recordEraDiagnostic('events-queue', 'event-enqueued', {
    type,
    queueLength: eventQueue.length,
    isProcessing,
    isWaiting,
    detailType: Array.isArray(detail) ? 'array' : typeof detail,
  }, diagnosticId);
  void processQueue().catch(error => {
    recordEraDiagnosticError('events-queue', 'process-queue-unhandled-rejection', error, {
      type,
      queueLength: eventQueue.length,
      isProcessing,
      isWaiting,
    }, diagnosticId);
    logger.error('pushToQueue', `ERA 队列处理器未捕获异常: ${String(error)}`, error);
  });
}

/**
 * **【核心事件处理器】**
 * 采用“锁-等待-释放-通知”机制，确保事件处理的连续性。
 */
async function processQueue() {
  const processingId = createEraDiagnosticId('era-queue-loop');
  const finishWatchdog = startEraDiagnosticWatchdog({
    source: 'events-queue',
    event: 'process-queue',
    correlationId: processingId,
    details: {
      entryQueueLength: eventQueue.length,
      entryIsProcessing: isProcessing,
      entryIsWaiting: isWaiting,
    },
  });
  // 如果已经有一个调用在“排队等待”，则本次调用直接返回，防止多个等待者。
  if (isWaiting) {
    logger.debug('processQueue', '已有处理函数在排队等待，本次调用忽略。');
    finishWatchdog('cancelled', { reason: 'another-waiter-exists' });
    return;
  }

  // 如果处理器正在忙碌，则进入“排队等待”状态。
  if (isProcessing) {
    logger.debug('processQueue', '处理器忙碌，进入排队等待状态...');
    isWaiting = true;
    // 等待当前处理器释放锁的信号
    await new Promise<void>(resolve => {
      unlockSignal = resolve;
    });
    isWaiting = false;
    logger.debug('processQueue', '等待结束，获取到处理权。');
  }

  // 获得处理权后，如果队列已经被前一个处理器清空，则无需做任何事。
  if (eventQueue.length === 0) {
    logger.debug('processQueue', '队列为空，无需处理。');
    finishWatchdog('cancelled', { reason: 'queue-empty-after-wait' });
    return;
  }

  // 【加锁】
  // 正式开始处理，加锁以阻止其他调用进入。
  isProcessing = true;
  let outcome: 'success' | 'error' = 'success';
  try {
    updateEraDiagnosticState('queue', {
      processingId,
      isProcessing,
      isWaiting,
      length: eventQueue.length,
      headType: eventQueue[0]?.type ?? null,
      headDiagnosticId: eventQueue[0]?.diagnosticId ?? null,
    });
    recordEraDiagnostic('events-queue', 'lock-acquired', {
      queueLength: eventQueue.length,
      firstType: eventQueue[0]?.type ?? null,
    }, processingId);
    logger.log('processQueue', '处理器启动');

    // 【防抖】
    const firstJob = eventQueue[0];
    const group = getEventGroup(firstJob.type);
    if (group !== 'API') {
      const debounceTime = EVENT_DEBOUNCE_MAP.get(firstJob.type) ?? 300;
      logger.log('processQueue', `启动事件收集窗口，等待 ${debounceTime}ms...`);
      await new Promise(resolve => setTimeout(resolve, debounceTime));
    }

    // 【调试日志】
    logger.debug(
      'processQueue',
      '事件收集窗口关闭，准备处理的队列内容:',
      () => JSON.stringify(eventQueue.map(e => e.type)),
    );

    // 【循环处理】
    // 只要队列不为空，就持续处理。这能确保在防抖期间新到达的事件也被纳入处理范围。
    let mkToIgnore: IgnoreRule | null = null;
    while (eventQueue.length > 0) {
      const batchToProcess = eventQueue.splice(0, eventQueue.length).filter(job => {
        if (!job.writeContext || isWriteContextCurrent(job.writeContext)) return true;
        recordEraDiagnostic('events-queue', 'stale-job-rejected', { type: job.type }, job.diagnosticId);
        return false;
      });
      if (batchToProcess.length === 0) continue;
      let finalJobs: EventJob[];
      try {
        finalJobs = mergeEventBatch(batchToProcess);
      } catch (error) {
        // 合并失败尚未执行任何任务；逐项合并以隔离坏任务，保留其他任务的原始顺序。
        outcome = 'error';
        finalJobs = [];
        for (const job of batchToProcess) {
          try {
            finalJobs.push(...mergeEventBatch([job]));
          } catch (jobError) {
            recordEraDiagnosticError('events-queue', 'batch-merge-failed', jobError, {
              type: job.type, diagnosticId: job.diagnosticId,
            }, job.diagnosticId);
          }
        }
        logger.error('processQueue', `事件批次合并失败: ${String(error)}`, error);
      }
      const batchContext = captureWriteContext();
      try { recordEraDiagnostic('events-queue', 'batch-merged', {
        originalCount: batchToProcess.length,
        finalCount: finalJobs.length,
        originalJobs: batchToProcess.map(job => ({ type: job.type, diagnosticId: job.diagnosticId })),
        finalJobs: finalJobs.map(job => ({ type: job.type, diagnosticId: job.diagnosticId })),
      }, processingId); } catch { /* 诊断故障不能丢弃已经合并的任务 */ }

      try { logger.debug(
        'processQueue',
        `开始处理一个新批次，包含 ${batchToProcess.length} 个原始事件，合并后为 ${finalJobs.length} 个任务。`,
      ); } catch { /* 同上 */ }

      for (const job of finalJobs) {
        try {
          if (!isWriteContextCurrent(job.writeContext ?? batchContext)) {
            recordEraDiagnostic('events-queue', 'stale-job-rejected', { type: job.type }, job.diagnosticId);
            continue;
          }
          job.writeContext ??= batchContext;
          mkToIgnore = await dispatchAndExecuteTask(job, mkToIgnore);
        } catch (error) {
          // 该项可能已经部分落库，不重放；后续合并后的任务直接按原顺序执行。
          outcome = 'error';
          try { recordEraDiagnosticError('events-queue', 'task-failed', error, {
            type: job.type, diagnosticId: job.diagnosticId,
          }, job.diagnosticId); } catch { /* 不阻断后续任务 */ }
          try { logger.error('processQueue', `事件 ${job.type} 执行失败: ${String(error)}`, error); } catch { /* 同上 */ }
        }
      }
      logger.debug('processQueue', '本轮批次处理完毕。');
    }

  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    // 释放锁和唤醒不依赖诊断或日志，避免收尾异常锁死队列。
    isProcessing = false;
    const signal = unlockSignal;
    unlockSignal = null;
    signal?.();
    let watchdogFinished = false;
    try {
      updateEraDiagnosticState('queue', {
        processingId: null,
        isProcessing,
        isWaiting,
        length: eventQueue.length,
        headType: eventQueue[0]?.type ?? null,
        headDiagnosticId: eventQueue[0]?.diagnosticId ?? null,
      });
      recordEraDiagnostic('events-queue', 'lock-released', {
        queueLength: eventQueue.length,
        hasUnlockWaiter: Boolean(unlockSignal),
      }, processingId);
      finishWatchdog(outcome, { queueLength: eventQueue.length });
      watchdogFinished = true;
      logger.log('processQueue', '处理器空闲，已释放锁。');

      // 如果有等待者，则发送解锁信号，让它立即开始。
    } finally {
      // 诊断自身抛错时也尽力结束 watchdog。
      try {
        if (!watchdogFinished) finishWatchdog('error', { queueLength: eventQueue.length });
      } finally {
        if (!signal && eventQueue.length > 0) void processQueue().catch(error =>
          logger.error('processQueue', `队列恢复失败: ${String(error)}`, error),
        );
      }
    }
    }
}
