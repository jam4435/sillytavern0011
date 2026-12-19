/**
 * @file ERA 变量框架 - 外部事件 API 实现模块
 * @description
 * 该模块是 ERA 框架与外部脚本交互的接口层。它实现了一系列自定义事件的处理器。
 *
 * **设计理念**:
 * ERA 框架不直接向外暴露函数调用接口。外部脚本与 ERA 交互的**唯一**方式是通过酒馆的
 * `eventEmit(eventName, eventData)` 函数，发送特定格式的事件。
 *
 * `index.ts` 模块会监听这些 `era:*` 前缀的事件，并将其推入 `event_queue.ts` 中进行处理。
 * 事件队列最终会调用本文件中对应的处理器函数（如 `insertByObject`）。
 *
 * 本模块中的函数通过一种巧妙、解耦的方式工作：它们在最新的 AI 消息末尾动态注入
 * `<VariableInsert>` 或 `<VariableEdit>` 指令块，然后调用酒馆的 `setChatMessages` 更新消息。
 * 这次修改会触发 `character_message_rendered` 等事件，被 ERA 的主监听器捕获，
 * 从而将 API 调用无缝地整合到 ERA 的原生解析和同步流程中。
 */

import _ from 'lodash';
import { scheduleUnthrottledTimeout } from '../../shared/unthrottledTimer';
import { createApiWriteScheduler } from './writeScheduler';
import { ERA_EVENT_EMITTER, EraTransactionDetail, EraTransactionOperation, WriteDonePayload } from '../utils/constants';
import { J, unescapeEraData } from '../utils/data';
import {
  createEraDiagnosticId,
  getActiveEraDiagnosticTask,
  recordEraDiagnostic,
  recordEraDiagnosticError,
  startEraDiagnosticWatchdog,
  updateEraDiagnosticState,
} from '../utils/diagnostics';
import { Logger } from '../utils/log';
import { findLastAiMessage, getMessageContent, updateMessageContent } from '../utils/message';
import { captureWriteContext, getWriteTargetVersion, isWriteContextCurrent, isWriteTargetVersionCurrent, onWriteContextInvalidated } from '../utils/writeContext';

const logger = new Logger('api-command');

// API 写入任务的接口定义
interface ApiWriteJob {
  blockTag: 'VariableInsert' | 'VariableEdit' | 'VariableDelete';
  blockContent: object;
  diagnosticIds?: string[];
  transactionIds?: string[];
  targetMessageId?: number;
  writeContext?: ReturnType<typeof captureWriteContext>;
  targetSwipeId?: number;
  targetVersion?: string;
}

const API_WRITE_FLUSH_DELAY = 75;
const VARIABLE_BLOCK_REGEX = /<(VariableInsert|VariableEdit|VariableDelete)>\s*([\s\S]*?)\s*<\/\1>/g;
const apiWriteQueue: ApiWriteJob[] = [];
let apiWriteFlushPromise: Promise<void> | null = null;

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyPlainObject(value: unknown) {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function cloneJson<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}

function stripCodeFence(text: unknown) {
  return String(text ?? '')
    .trim()
    .replace(/^\x60{3}(?:json)?\s*/i, '')
    .replace(/\x60{3}$/i, '')
    .trim();
}

function parseBlockContent(rawContent: string) {
  const content = stripCodeFence(rawContent);
  if (!content) {
    return null;
  }
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function mergeInsertFirstWins(target: Record<string, any>, source: Record<string, any>) {
  for (const key of Object.keys(source || {})) {
    const sourceValue = source[key];
    const targetValue = target[key];
    if (!(key in target)) {
      target[key] = cloneJson(sourceValue);
      continue;
    }
    if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
      mergeInsertFirstWins(targetValue, sourceValue);
    }
  }
  return target;
}

function mergeUpdateLastWins(target: Record<string, any>, source: Record<string, any>) {
  for (const key of Object.keys(source || {})) {
    const sourceValue = source[key];
    const targetValue = target[key];
    if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
      mergeUpdateLastWins(targetValue, sourceValue);
    } else {
      target[key] = cloneJson(sourceValue);
    }
  }
  return target;
}

function mergeDeleteUnion(target: Record<string, any>, source: Record<string, any>) {
  for (const key of Object.keys(source || {})) {
    const sourceValue = source[key];
    const targetValue = target[key];
    if (!(key in target)) {
      target[key] = cloneJson(sourceValue);
      continue;
    }
    if (isEmptyPlainObject(targetValue) || isEmptyPlainObject(sourceValue)) {
      target[key] = {};
      continue;
    }
    if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
      mergeDeleteUnion(targetValue, sourceValue);
    }
  }
  return target;
}

function mergeJobInto(targetJob: ApiWriteJob, sourceJob: ApiWriteJob) {
  if (
    targetJob.blockTag !== sourceJob.blockTag ||
    targetJob.targetMessageId !== sourceJob.targetMessageId ||
    targetJob.writeContext?.generation !== sourceJob.writeContext?.generation ||
    targetJob.writeContext?.chatId !== sourceJob.writeContext?.chatId ||
    targetJob.targetSwipeId !== sourceJob.targetSwipeId ||
    targetJob.targetVersion !== sourceJob.targetVersion
  ) {
    return false;
  }
  if (targetJob.blockTag === 'VariableInsert') {
    mergeInsertFirstWins(targetJob.blockContent, sourceJob.blockContent);
  } else if (targetJob.blockTag === 'VariableEdit') {
    mergeUpdateLastWins(targetJob.blockContent, sourceJob.blockContent);
  } else {
    mergeDeleteUnion(targetJob.blockContent, sourceJob.blockContent);
  }
  targetJob.diagnosticIds = Array.from(
    new Set([...(targetJob.diagnosticIds ?? []), ...(sourceJob.diagnosticIds ?? [])]),
  );
  targetJob.transactionIds = Array.from(
    new Set([...(targetJob.transactionIds ?? []), ...(sourceJob.transactionIds ?? [])]),
  );
  return true;
}

function mergeAdjacentJobs(jobs: ApiWriteJob[]) {
  const merged: ApiWriteJob[] = [];
  for (const job of jobs) {
    const normalizedJob: ApiWriteJob = {
      blockTag: job.blockTag,
      blockContent: cloneJson(job.blockContent || {}),
      diagnosticIds: [...(job.diagnosticIds ?? [])],
      transactionIds: [...(job.transactionIds ?? [])],
      targetMessageId: job.targetMessageId,
      writeContext: job.writeContext,
      targetSwipeId: job.targetSwipeId,
      targetVersion: job.targetVersion,
    };
    const lastJob = merged[merged.length - 1];
    if (lastJob && mergeJobInto(lastJob, normalizedJob)) {
      continue;
    }
    merged.push(normalizedJob);
  }
  return merged;
}

function buildVariableBlock(job: ApiWriteJob) {
  let contentString: string;
  try {
    contentString = JSON.stringify(job.blockContent ?? {});
  } catch {
    contentString = J(job.blockContent ?? {});
  }
  return '\n<' + job.blockTag + '>\n' + contentString + '\n</' + job.blockTag + '>';
}

function compressVariableBlocksInText(text: string) {
  if (!text || text.indexOf('<Variable') < 0) {
    return text || '';
  }

  VARIABLE_BLOCK_REGEX.lastIndex = 0;
  let output = '';
  let cursor = 0;
  let pendingJob: ApiWriteJob | null = null;

  const flushPending = () => {
    if (!pendingJob) {
      return;
    }
    output += buildVariableBlock(pendingJob);
    pendingJob = null;
  };

  let match: RegExpExecArray | null;
  while ((match = VARIABLE_BLOCK_REGEX.exec(text)) !== null) {
    const before = text.slice(cursor, match.index);
    const blockContent = parseBlockContent(match[2]);
    const blockTag = match[1] as ApiWriteJob['blockTag'];
    if (!blockContent || !isPlainObject(blockContent)) {
      flushPending();
      output += before + match[0];
      cursor = match.index + match[0].length;
      continue;
    }

    const currentJob: ApiWriteJob = { blockTag, blockContent };
    if (pendingJob && before.trim() === '' && pendingJob.blockTag === blockTag) {
      mergeJobInto(pendingJob, currentJob);
    } else {
      flushPending();
      output += before;
      pendingJob = {
        blockTag,
        blockContent: cloneJson(blockContent),
      };
    }
    cursor = match.index + match[0].length;
  }

  flushPending();
  output += text.slice(cursor);
  return output;
}

/**
 * 不允许连续 API 事务在前一次 ERA 写入尚未完成时再次修改同一楼内容。
 * 否则旧任务已经解析消息、尚在异步写变量时，新事务可能追加变量块，
 * 造成某次 apply 的 EditLog 只反映部分消息状态。
 * 以事务 ID 为确认条件，避免误把无关的 writeDone 当成完成信号。
 */
function waitForTransactionWriteDone(messageId: number, transactionIds: string[]) {
  let stop = () => {};
  if (transactionIds.length === 0) return { promise: Promise.resolve(true), stop };
  let finish: (confirmed: boolean) => void = () => {};
  const promise = new Promise<boolean>(resolve => { finish = resolve; });
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let registration: { stop?: () => void } | null = null;
  let removeInvalidationListener = () => {};
  const complete = (confirmed: boolean) => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    registration?.stop?.();
    removeInvalidationListener();
    finish(confirmed);
  };
  try {
    removeInvalidationListener = onWriteContextInvalidated(() => complete(false));
    registration = eventOn('era:writeDone', (payload: any) => {
      if (payload?.message_id !== messageId || payload?.actions?.apiWrite !== true) return;
      const ids = [
        ...(Array.isArray(payload.transactionIds) ? payload.transactionIds : []),
        payload.transactionId,
      ];
      if (transactionIds.every(id => ids.includes(id))) complete(true);
    }) as { stop?: () => void };
    timer = setTimeout(() => complete(false), 15_000);
    stop = () => complete(false);
  } catch {
    // 监听失败不能阻塞现有 API 提交流程，但记录为未确认。
    complete(false);
  }
  return { promise, stop };
}

async function flushApiWriteQueue() {
  if (apiWriteFlushPromise) {
    recordEraDiagnostic('api-command', 'flush-reused-inflight-promise', {
      queuedJobCount: apiWriteQueue.length,
    });
    return apiWriteFlushPromise;
  }

  apiWriteFlushPromise = (async () => {
    // 一次 flush 只处理同一个目标楼层的连续任务，避免不同楼层的事务被合并。
    const targetMessageId = apiWriteQueue[0]?.targetMessageId;
    const jobs: ApiWriteJob[] = [];
    const firstJob = apiWriteQueue[0];
    while (apiWriteQueue.length > 0 && apiWriteQueue[0].targetMessageId === targetMessageId &&
      apiWriteQueue[0].writeContext?.generation === firstJob?.writeContext?.generation &&
      apiWriteQueue[0].writeContext?.chatId === firstJob?.writeContext?.chatId &&
      apiWriteQueue[0].targetSwipeId === firstJob?.targetSwipeId &&
      apiWriteQueue[0].targetVersion === firstJob?.targetVersion) {
      jobs.push(apiWriteQueue.shift()!);
    }
    if (jobs.length === 0) {
      return;
    }
    const flushId = createEraDiagnosticId('era-api-flush');
    const sourceDiagnosticIds = jobs.flatMap(job => job.diagnosticIds ?? []);
    const transactionIds = Array.from(new Set(jobs.flatMap(job => job.transactionIds ?? [])));
    const finishWatchdog = startEraDiagnosticWatchdog({
      source: 'api-command',
      event: 'flush-api-write-queue',
      correlationId: flushId,
      details: {
        sourceDiagnosticIds,
        transactionIds,
        jobCount: jobs.length,
        queuedAfterSplice: apiWriteQueue.length,
      },
    });
    updateEraDiagnosticState('apiWriteFlush', {
      flushId,
      sourceDiagnosticIds,
      jobCount: jobs.length,
      phase: 'find-target-message',
    });

    try {
      if (!firstJob.writeContext || !isWriteContextCurrent(firstJob.writeContext)) throw new Error('API 写入上下文已过期');
      const targetMessage = targetMessageId === undefined ? null
        : getChatMessages(targetMessageId, { role: 'assistant', include_swipes: true })
          .find(message => message.message_id === targetMessageId) ?? null;
      if (!targetMessage) {
        const message = targetMessageId === undefined
          ? '找不到任何 AI 消息，无法执行 API 写入。'
          : `指定的 assistant 楼层 ${targetMessageId} 不存在，已取消写入；不会回退到最新楼层。`;
        logger.warn('flushApiWriteQueue', message);
        recordEraDiagnostic('api-command', 'target-message-not-found', {
          targetMessageId: targetMessageId ?? null,
          reason: message,
          transactionIds,
        }, flushId);
        finishWatchdog('cancelled', {
          targetMessageId: targetMessageId ?? null,
          reason: 'target-message-not-found',
        });
        return;
      }
      if (Number(targetMessage.swipe_id ?? 0) !== firstJob.targetSwipeId) throw new Error('API 写入目标 swipe 已改变');
      if (!firstJob.targetVersion || !isWriteTargetVersionCurrent(firstJob.targetVersion, getMessageContent(targetMessage))) {
        throw new Error('API 写入目标消息版本已改变');
      }

      const originalContent = getMessageContent(targetMessage) ?? '';
      const compactedOriginal = compressVariableBlocksInText(originalContent);
      const mergedJobs = mergeAdjacentJobs(jobs);
      const appendedBlocks = mergedJobs.map(buildVariableBlock).join('');
      const newContent = compressVariableBlocksInText(compactedOriginal + appendedBlocks);

      logger.log(
        'flushApiWriteQueue',
        '批量写入 ' +
          jobs.length +
          ' 个 API 任务，合并后 ' +
          mergedJobs.length +
          ' 个变量块到消息 ID ' +
          targetMessage.message_id +
          '...',
      );
      updateEraDiagnosticState('apiWriteFlush', {
        flushId,
        sourceDiagnosticIds,
        jobCount: jobs.length,
        mergedJobCount: mergedJobs.length,
        messageId: targetMessage.message_id,
        phase: 'set-chat-message',
      });
      recordEraDiagnostic(
        'api-command',
        'flush-message-selected',
        {
          sourceDiagnosticIds,
          messageId: targetMessage.message_id,
          jobCount: jobs.length,
          mergedJobCount: mergedJobs.length,
          originalContentLength: originalContent.length,
          compactedOriginalLength: compactedOriginal.length,
          appendedBlocksLength: appendedBlocks.length,
          newContentLength: newContent.length,
        },
        flushId,
      );
      if (!isWriteContextCurrent(firstJob.writeContext)) throw new Error('API 写入上下文已过期');
      await updateMessageContent(targetMessage, newContent, flushId);
      if (!isWriteContextCurrent(firstJob.writeContext)) throw new Error('API 写入后上下文已过期，停止后续确认');
      const currentTarget = getChatMessages(targetMessageId!, { role: 'assistant', include_swipes: true })
        .find(message => message.message_id === targetMessageId);
      if (!currentTarget || Number(currentTarget.swipe_id ?? 0) !== firstJob.targetSwipeId ||
        (firstJob.targetVersion?.startsWith('mk:') &&
          getWriteTargetVersion(getMessageContent(currentTarget)) !== firstJob.targetVersion)) {
        throw new Error('API 写入后目标 swipe 已改变，停止后续确认');
      }

      updateEraDiagnosticState('apiWriteFlush', {
        flushId,
        sourceDiagnosticIds,
        jobCount: jobs.length,
        mergedJobCount: mergedJobs.length,
        messageId: targetMessage.message_id,
        phase: 'emit-api-write',
      });
      const emittedAt = Date.now();
      // 在 emit 之前订阅确认，且保持 flush 锁至 ERA 实际完成，避免同楼事务写入交错。
      const acknowledgement = waitForTransactionWriteDone(targetMessage.message_id, transactionIds);
      const emission = eventEmit(ERA_EVENT_EMITTER.API_WRITE, {
        flushId,
        sourceDiagnosticIds,
        messageId: targetMessage.message_id,
        ...(transactionIds.length > 0 ? { transactionIds } : {}),
        ...(transactionIds.length === 1 ? { transactionId: transactionIds[0] } : {}),
      });
      void emission.then(
        () =>
          recordEraDiagnostic(
            'api-command',
            'api-write-listeners-settled',
            {
              messageId: targetMessage.message_id,
              durationMs: Date.now() - emittedAt,
            },
            flushId,
          ),
        error =>
          recordEraDiagnosticError(
            'api-command',
            'api-write-listeners-failed',
            error,
            {
              messageId: targetMessage.message_id,
              durationMs: Date.now() - emittedAt,
            },
            flushId,
          ),
      );
      // 只有完成本事务的应用（而非仅完成消息内容追加）才允许后续事务刷新消息。
      // 无事务 ID 的传统写入沿用现有异步行为；事务写入在超时后降级并留下诊断。
      const confirmed = await acknowledgement.promise;
      if (!confirmed && transactionIds.length > 0) {
        recordEraDiagnostic('api-command', 'api-transaction-ack-timeout', {
          flushId, messageId: targetMessage.message_id, transactionIds,
          reason: '未收到对应 era:writeDone，无法确认 EditLog 已完成写入',
        }, flushId);
        logger.warn('flushApiWriteQueue', '事件事务未能在 15 秒内确认 ERA 记账完成', transactionIds);
      }
      finishWatchdog(confirmed ? 'success' : 'error', {
        messageId: targetMessage.message_id,
        mergedJobCount: mergedJobs.length,
        transactionIds,
      });
      logger.log('flushApiWriteQueue', '事务完成确认：' + transactionIds.join(', '));
    } catch (error) {
      finishWatchdog('error', { error: error instanceof Error ? error.message : String(error) });
      recordEraDiagnosticError(
        'api-command',
        'flush-api-write-queue-error',
        error,
        {
          sourceDiagnosticIds,
          jobCount: jobs.length,
        },
        flushId,
      );
      throw error;
    } finally {
      updateEraDiagnosticState('apiWriteFlush', null);
    }
  })().finally(() => {
    apiWriteFlushPromise = null;
    if (apiWriteQueue.length > 0) {
      scheduleApiWriteFlush();
    }
  });

  return apiWriteFlushPromise;
}

const apiWriteQueueLengthsAtSchedule = new Map<number, number>();

const apiWriteScheduler = createApiWriteScheduler({
  delayMs: API_WRITE_FLUSH_DELAY,
  scheduleTimeout: scheduleUnthrottledTimeout,
  flush: start => {
    void flushApiWriteQueue().catch(error => {
      recordEraDiagnosticError('api-command', 'scheduled-flush-unhandled-error', error, {
        queuedJobCount: apiWriteQueue.length,
        scheduledAt: start.scheduledAt,
        expectedAt: start.expectedAt,
        actualStartAt: start.actualStartAt,
        lagMs: start.lagMs,
        timerSource: start.source,
      });
      logger.error('scheduleApiWriteFlush', `批量 API 写入异常: ${String(error)}`, error);
    });
  },
  onScheduled: schedule => {
    const queueLengthAtSchedule = apiWriteQueue.length;
    // 同一时刻最多只有一个待执行调度；提升路径会用新 id 替换旧 timer。
    apiWriteQueueLengthsAtSchedule.clear();
    apiWriteQueueLengthsAtSchedule.set(schedule.id, queueLengthAtSchedule);
    recordEraDiagnostic('api-command', 'flush-api-write-queue-scheduled', {
      scheduledAt: schedule.scheduledAt,
      expectedAt: schedule.expectedAt,
      delayMs: schedule.delayMs,
      timerSource: schedule.source,
      queueLengthAtSchedule,
      visibilityState: document.visibilityState,
    });
    updateEraDiagnosticState('apiWriteQueue', {
      length: apiWriteQueue.length,
      flushScheduled: true,
      flushRunning: false,
      scheduledAt: schedule.scheduledAt,
      expectedAt: schedule.expectedAt,
      timerSource: schedule.source,
    });
  },
  onStarted: start => {
    const queueLengthAtSchedule = apiWriteQueueLengthsAtSchedule.get(start.id) ?? apiWriteQueue.length;
    apiWriteQueueLengthsAtSchedule.delete(start.id);
    const queueLengthAtStart = apiWriteQueue.length;
    recordEraDiagnostic('api-command', 'scheduled-flush-started', {
      scheduledAt: start.scheduledAt,
      expectedAt: start.expectedAt,
      actualStartAt: start.actualStartAt,
      lagMs: start.lagMs,
      timerSource: start.source,
      queueLengthAtSchedule,
      queueLengthAtStart,
      visibilityState: document.visibilityState,
    });
    updateEraDiagnosticState('apiWriteQueue', {
      length: queueLengthAtStart,
      flushScheduled: false,
      flushRunning: true,
      scheduledAt: start.scheduledAt,
      expectedAt: start.expectedAt,
      actualStartAt: start.actualStartAt,
      lagMs: start.lagMs,
      timerSource: start.source,
    });
  },
  onScheduleError: (error, scheduleKind) => {
    recordEraDiagnosticError('api-command', 'schedule-flush-timer-error', error, {
      scheduleKind,
      queuedJobCount: apiWriteQueue.length,
      visibilityState: document.visibilityState,
    });
  },
});

function scheduleApiWriteFlush() {
  if (apiWriteScheduler.hasPending() || apiWriteFlushPromise) {
    return;
  }
  apiWriteScheduler.schedule();
}

// ==================================================================
// API 事件参考
// (事件名称的常量定义见于 `constants.ts` 中的 `ERA_API_EVENTS` 对象)
// ==================================================================

/**
 * @section API Event: 'era:insertByObject'
 * @description 通过一个对象，非破坏性地插入新变量。只会写入不存在的路径。
 * @param {object} detail - 要插入的变量对象。
 * @example
 * eventEmit('era:insertByObject', {
 *   player: { name: "勇者", hp: 100, inventory: [] }
 * });
 */

/**
 * @section API Event: 'era:updateByObject'
 * @description 通过一个对象，修改已存在的变量。如果路径不存在，则忽略。
 * @param {object} detail - 要更新的变量对象。
 * @example
 * eventEmit('era:updateByObject', {
 *   player: { hp: 120, status: 'blessed' }
 * });
 */

/**
 * @section API Event: 'era:insertByPath'
 * @description 通过指定路径和值，非破坏性地插入一个新变量。
 * @param {object} detail - 包含路径和值的对象。
 * @param {string} detail.path - 变量的路径，使用点或方括号表示法。
 * @param {*} detail.value - 要插入的值。
 * @example
 * eventEmit('era:insertByPath', {
 *   path: 'player.inventory[0]',
 *   value: { name: '生命药水', count: 3 }
 * });
 */

/**
 * @section API Event: 'era:updateByPath'
 * @description 通过指定路径和值，修改一个已存在的变量。
 * @param {object} detail - 包含路径和值的对象。
 * @param {string} detail.path - 变量的路径。
 * @param {*} detail.value - 要设置的新值。可以是直接的值，也可以是运算表达式。
 * @example
 * eventEmit('era:updateByPath', {
 *   path: 'player.hp',
 *   value: '+=10'
 * });
 */

/**
 * @section API Event: 'era:deleteByObject'
 * @description 通过一个对象，删除已存在的变量。
 * @param {object} detail - 描述要删除路径的结构。值的结构决定了删除行为。
 * @example
 * // 准备删除 player.gold。指令中 gold 的值必须是空对象 {}
 * eventEmit('era:deleteByObject', { player: { gold: {} } });
 *
 * // 准备删除整个 player 对象。
 * eventEmit('era:deleteByObject', { player: {} });
 *
 * // **重要**: 如果 player 对象包含 gold 和 mana 两个属性，
 * // 以下指令只会删除 gold 和 mana，而 player 对象本身会被保留（变为空对象）。
 * // 这与 `eventEmit('era:deleteByObject', { player: {} })` 的效果是不同的。
 * eventEmit('era:deleteByObject', { player: { gold: {}, mana: {} } });
 */

/**
 * @section API Event: 'era:deleteByPath'
 * @description 通过指定路径，删除一个已存在的变量。
 * @param {object} detail - 包含路径的对象。
 * @param {string} detail.path - 要删除的变量的路径。
 * @example
 * eventEmit('era:deleteByPath', { path: 'player.inventory[0]' });
 */

/**
 * @section API Event: 'era:transactionByObject'
 * @description 按顺序批量执行对象插入、更新或删除，并在同一个 API 写入窗口内提交。
 * @param {EraTransactionDetail} detail - 带唯一事务 ID 的非空操作列表。
 * @example
 * eventEmit('era:transactionByObject', {
 *   transactionId: 'checkout-42',
 *   operations: [
 *     { type: 'delete', payload: { player: { obsolete: {} } } },
 *     { type: 'insert', payload: { player: { route: 'B' } } },
 *     { type: 'update', payload: { player: { hp: 80 } } }
 *   ]
 * });
 */

// ==================================================================
// 内部核心函数
// ==================================================================

/**
 * 在聊天记录中查找并返回最后一条由 AI 发送的消息。
 * 这是注入变量修改指令的目标消息。
 * @returns {Promise<any | null>} 返回找到的消息对象，如果不存在 AI 消息则返回 null。
 */

/**
 * 执行一次 API 写入操作。
 * 它将指定的变量修改块追加到最后一条 AI 消息的末尾，然后调度一个 'era:apiWrite' 事件。
 * @param {ApiWriteJob} job - 要执行的写入任务。
 */
function performApiWrites(jobs: ApiWriteJob[]) {
  const parentDiagnosticId = getActiveEraDiagnosticTask();
  const writeContext = captureWriteContext();
  // 先完整克隆整批任务，再一次性追加。任一 payload 无法序列化时，队列不会留下半个事务。
  const queuedJobs = jobs.map(job => {
    const diagnosticId = createEraDiagnosticId('era-api-write');
    const target = job.targetMessageId === undefined
      ? findLastAiMessage()
      : getChatMessages(job.targetMessageId, { role: 'assistant', include_swipes: true })
        .find(message => message.message_id === job.targetMessageId);
    return {
      blockTag: job.blockTag,
      blockContent: cloneJson(job.blockContent || {}),
      diagnosticIds: [diagnosticId],
      transactionIds: [...(job.transactionIds ?? [])],
      targetMessageId: job.targetMessageId ?? target?.message_id,
      targetSwipeId: target ? Number(target.swipe_id ?? 0) : undefined,
      targetVersion: target ? getWriteTargetVersion(getMessageContent(target)) : undefined,
      writeContext,
    } satisfies ApiWriteJob;
  });

  apiWriteQueue.push(...queuedJobs);
  queuedJobs.forEach(job => {
    const diagnosticId = job.diagnosticIds?.[0];
    recordEraDiagnostic(
      'api-command',
      'api-write-enqueued',
      {
        parentDiagnosticId,
        blockTag: job.blockTag,
        topLevelKeys: Object.keys(job.blockContent || {}),
        transactionIds: job.transactionIds ?? [],
        queueLength: apiWriteQueue.length,
        flushScheduled: apiWriteScheduler.hasPending(),
        flushRunning: apiWriteFlushPromise !== null,
      },
      diagnosticId,
    );
  });
  updateEraDiagnosticState('apiWriteQueue', {
    length: apiWriteQueue.length,
    flushScheduled: apiWriteScheduler.hasPending(),
    flushRunning: apiWriteFlushPromise !== null,
  });
  logger.log(
    'performApiWrites',
    'API 任务批量入队 ' + queuedJobs.length + ' 个，当前队列长度: ' + apiWriteQueue.length,
  );
  scheduleApiWriteFlush();
}

function performApiWrite(job: ApiWriteJob) {
  performApiWrites([job]);
}

// ==================================================================
// 事件处理器实现 (由 event_queue.ts 调用)
// ==================================================================

/**
 * **【处理器】** 处理 `era:insertByObject` 事件。
 * @param {object} data - 从事件的 `detail` 中获取的变量对象。
 */
export function insertByObject(data: object) {
  performApiWrite({ blockTag: 'VariableInsert', blockContent: data });
}

/**
 * **【处理器】** 处理 `era:updateByObject` 事件。
 * @param {object} data - 从事件的 `detail` 中获取的变量对象。
 */
export function updateByObject(data: object) {
  performApiWrite({ blockTag: 'VariableEdit', blockContent: data });
}

/**
 * **【处理器】** 处理 `era:insertByPath` 事件。
 * @param {string} path - 从事件 `detail` 的 `path` 属性获取。
 * @param {*} value - 从事件 `detail` 的 `value` 属性获取。
 */
export function insertByPath(path: string, value: any) {
  const block = _.set({}, path, value);
  performApiWrite({ blockTag: 'VariableInsert', blockContent: block });
}

/**
 * **【处理器】** 处理 `era:updateByPath` 事件。
 * @param {string} path - 从事件 `detail` 的 `path` 属性获取。
 * @param {*} value - 从事件 `detail` 的 `value` 属性获取。
 */
export function updateByPath(path: string, value: any) {
  const block = _.set({}, path, value);
  performApiWrite({ blockTag: 'VariableEdit', blockContent: block });
}

/**
 * **【处理器】** 处理 `era:deleteByObject` 事件。
 * @param {object} data - 从事件的 `detail` 中获取的变量结构。
 */
export function deleteByObject(data: object) {
  performApiWrite({ blockTag: 'VariableDelete', blockContent: data });
}

/**
 * **【处理器】** 处理 `era:deleteByPath` 事件。
 * @param {string} path - 从事件 `detail` 的 `path` 属性获取。
 */
export function deleteByPath(path: string) {
  // 对于删除操作，我们用一个空对象作为值来表示删除该路径的意图
  const block = _.set({}, path, {});
  performApiWrite({ blockTag: 'VariableDelete', blockContent: block });
}

function getTransactionBlockTag(operation: EraTransactionOperation): ApiWriteJob['blockTag'] {
  if (operation.type === 'insert') {
    return 'VariableInsert';
  }
  if (operation.type === 'update') {
    return 'VariableEdit';
  }
  return 'VariableDelete';
}

function assertValidTransactionDetail(detail: unknown): asserts detail is EraTransactionDetail {
  if (!_.isPlainObject(detail)) {
    throw new TypeError('era:transactionByObject 的 detail 必须是普通对象。');
  }

  const transaction = detail as Partial<EraTransactionDetail>;
  if (
    transaction.targetMessageId !== undefined &&
    (!Number.isInteger(transaction.targetMessageId) || transaction.targetMessageId < 0)
  ) {
    throw new TypeError('era:transactionByObject 的 targetMessageId 必须是非负整数。');
  }
  if (typeof transaction.transactionId !== 'string' || transaction.transactionId.trim() === '') {
    throw new TypeError('era:transactionByObject 的 transactionId 必须是非空字符串。');
  }
  if (!Array.isArray(transaction.operations) || transaction.operations.length === 0) {
    throw new TypeError('era:transactionByObject 的 operations 必须是非空数组。');
  }

  transaction.operations.forEach((operation, index) => {
    if (!_.isPlainObject(operation)) {
      throw new TypeError(`era:transactionByObject 的 operations[${index}] 必须是普通对象。`);
    }
    if (!['insert', 'update', 'delete'].includes(operation.type)) {
      throw new TypeError(`era:transactionByObject 的 operations[${index}].type 必须是 insert、update 或 delete。`);
    }
    if (!_.isPlainObject(operation.payload)) {
      throw new TypeError(`era:transactionByObject 的 operations[${index}].payload 必须是普通对象。`);
    }
  });
}

/**
 * **【处理器】** 按声明顺序把一组对象操作加入同一个 API 写入窗口。
 *
 * 每个 operation 都保留为现有队列中的独立任务；相邻同类任务仍由既有合并规则压缩。
 * 同步入队可确保 75ms 调度只更新一次消息并只触发一次 `era:apiWrite`。
 */
export function transactionByObject(detail: EraTransactionDetail) {
  let jobs: ApiWriteJob[];
  try {
    assertValidTransactionDetail(detail);
    const transactionId = detail.transactionId.trim();
    // 提前完成 JSON 序列化校验；此处仍未触及 API 写入队列。
    jobs = detail.operations.map(operation => ({
      blockTag: getTransactionBlockTag(operation),
      blockContent: cloneJson(operation.payload),
      transactionIds: [transactionId],
      targetMessageId: detail.targetMessageId,
    }));
  } catch (error) {
    if (error instanceof Error) Object.assign(error, { eraWriteNotApplied: true });
    throw error;
  }
  performApiWrites(jobs);
}

// ==================================================================
// 事件广播器实现 (由 variable_change_processor.ts 等内部模块调用)
// ==================================================================

/**
 * **【广播器】** 触发 `era:writeDone` 事件。
 * 当一次完整的变量写入操作（包括增、删、改）在 `variable_change_processor.ts` 中成功完成后，
 * 应调用此函数。它向外部脚本广播一个事件，通知它们变量状态已发生改变，并提供详细的上下文。
 *
 * @param {WriteDonePayload} payload - 包含写入操作关键信息的事件负载。
 * @example
 * // 这是一个在外部脚本中监听此事件的示例：
 * eventOn('era:writeDone', (detail) => {
 *   const { mk, message_id, actions, selectedMks, editLogs, stat, statWithoutMeta } = detail;
 *   console.log(`ERA 变量已更新！消息 ID: ${message_id}, MK: ${mk}`);
 *   console.log('执行的操作:', actions);
 *
 *   // 你可以根据需要使用 stat (带 meta) 或 statWithoutMeta (不带 meta)
 *   console.log('最新的纯净状态数据:', statWithoutMeta);
 *
 *   // 此时可以根据最新的状态数据更新你自己的 UI 或执行其他逻辑
 * });
 */
export function emitWriteDoneEvent(payload: WriteDonePayload) {
  // 在广播前，对需要暴露给外部的数据进行反转义
  const unescapedPayload = {
    ...payload,
    stat: unescapeEraData(payload.stat),
    statWithoutMeta: unescapeEraData(payload.statWithoutMeta),
  };

  logger.debug('emitWriteDoneEvent', 'writeDone事件广播数据反转义', {
    before: { stat: payload.stat, statWithoutMeta: payload.statWithoutMeta },
    after: { stat: unescapedPayload.stat, statWithoutMeta: unescapedPayload.statWithoutMeta },
  });

  const correlationId = getActiveEraDiagnosticTask() ?? createEraDiagnosticId('era-write-done');
  const emittedAt = Date.now();
  recordEraDiagnostic(
    'api-command',
    'write-done-emitting',
    {
      messageId: payload.message_id,
      mk: payload.mk,
      actions: payload.actions,
      consecutiveProcessingCount: payload.consecutiveProcessingCount,
    },
    correlationId,
  );
  const emission = eventEmit(ERA_EVENT_EMITTER.WRITE_DONE, unescapedPayload);
  void emission.then(
    () =>
      recordEraDiagnostic(
        'api-command',
        'write-done-listeners-settled',
        {
          messageId: payload.message_id,
          mk: payload.mk,
          durationMs: Date.now() - emittedAt,
        },
        correlationId,
      ),
    error =>
      recordEraDiagnosticError(
        'api-command',
        'write-done-listeners-failed',
        error,
        {
          messageId: payload.message_id,
          mk: payload.mk,
          durationMs: Date.now() - emittedAt,
        },
        correlationId,
      ),
  );
  logger.log(
    'emitWriteDoneEvent',
    `已触发 ${ERA_EVENT_EMITTER.WRITE_DONE} 事件。操作: ${JSON.stringify(
      payload.actions,
    )}, MK: ${payload.mk}, MsgID: ${payload.message_id}, 连续处理次数: ${payload.consecutiveProcessingCount}`,
  );
}
