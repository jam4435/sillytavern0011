'use strict';

import _ from 'lodash';
import {
  deleteByObject,
  deleteByPath,
  emitWriteDoneEvent,
  insertByObject,
  insertByPath,
  transactionByObject,
  updateByObject,
  updateByPath,
} from '../api/command';
import { forceRenderRecentMessages } from '../api/macro/patch';
import { ApplyVarChange } from '../core/crud/patcher';
import { ensureMessageKey, ensureMkForLatestMessage, readMessageKey, updateLatestSelectedMk } from '../core/key/mk';
import { rollbackByMk } from '../core/rollback';
import { resyncStateOnHistoryChange } from '../core/sync';
import { recordHistoryBranchMkAudit } from '../../shared/historyBranchMkAudit';
import { ApiWriteEventPayload, ERA_API_EVENTS, ERA_EVENT_EMITTER, LOGS_PATH, SEL_PATH } from '../utils/constants';
import { getEraData, removeMetaFields } from '../utils/era_data';
import {
  createEraDiagnosticId,
  getActiveEraDiagnosticTask,
  recordEraDiagnostic,
  recordEraDiagnosticError,
  setActiveEraDiagnosticTask,
  startEraDiagnosticWatchdog,
  updateEraDiagnosticState,
} from '../utils/diagnostics';
import { logContext, Logger } from '../utils/log';
import { collectSyncIdsFromDetail, EventJob, getEventGroup } from './merger';
import { isWriteContextCurrent, isWriteTargetVersionCurrent } from '../utils/writeContext';
import { findLastAiMessage, getMessageContent } from '../utils/message';

const logger = new Logger('events-dispatcher');

/**
 * @constant {number} RENDER_EVENTS_TO_IGNORE_AFTER_MK_INJECTION
 * @description 当 `ensureMessageKey` 注入一个新的 MK 后，需要忽略的由该操作触发的 `character_message_rendered` 事件的数量。
 * 通常设置为 1，因为一次消息内容更新通常只会触发一次渲染事件。
 */
const RENDER_EVENTS_TO_IGNORE_AFTER_MK_INJECTION = 1;

/**
 * @interface IgnoreRule
 * @description 定义了因 MK 注入而需要忽略后续渲染事件的规则。
 */
export interface IgnoreRule {
  mk: string;
  ignoreCount: number;
}

/**
 * @interface ConsecutiveMkState
 * @description 定义了用于追踪同一个 MK 被连续处理次数的状态。
 */
export interface ConsecutiveMkState {
  mk: string | null;
  count: number;
}

/**
 * @var {ConsecutiveMkState | null} consecutiveMkState
 * @description 追踪同一个 MK 被连续处理次数的状态。
 * **作用域**: 跨批次持久化。在整个脚本生命周期内，记录字面意义上的“上一次”执行的 MK。
 */
let consecutiveMkState: ConsecutiveMkState | null = null;

/**
 * **【辅助函数】处理由 MK 注入触发的冗余渲染事件**
 * @param eventType - 当前事件的类型。
 * @param currentMk - 当前消息的 MK。
 * @param mkToIgnore - 当前的忽略规则。
 * @returns {{ shouldSkip: boolean; newIgnoreRule: IgnoreRule | null }} - 返回是否应跳过此事件，以及更新后的忽略规则。
 */
function handleRedundantRenderEvent(
  eventType: string,
  currentMk: string | null,
  mkToIgnore: IgnoreRule | null,
): { shouldSkip: boolean; newIgnoreRule: IgnoreRule | null } {
  if (mkToIgnore && eventType === tavern_events.CHARACTER_MESSAGE_RENDERED && currentMk === mkToIgnore.mk) {
    logger.log(
      'handleRedundantRenderEvent',
      `忽略由 MK (${mkToIgnore.mk}) 注入触发的冗余渲染事件。剩余忽略次数: ${mkToIgnore.ignoreCount - 1}`,
    );
    mkToIgnore.ignoreCount--;
    if (mkToIgnore.ignoreCount <= 0) {
      mkToIgnore = null; // 忽略次数用完，重置
      logger.log('handleRedundantRenderEvent', `忽略次数用完`);
    }
    return { shouldSkip: true, newIgnoreRule: mkToIgnore };
  }
  return { shouldSkip: false, newIgnoreRule: mkToIgnore };
}

/**
 * **【任务执行器】**
 * 负责执行单个事件任务，包含所有前置、后置处理和错误捕获。
 * @param {EventJob} job - 要执行的事件任务。
 * @param {IgnoreRule | null} mkToIgnore - 当前的忽略规则。**作用域**: 仅在单次批处理 (event queue processing loop) 中生效。
 * @returns {Promise<IgnoreRule | null>} - 返回更新后的忽略规则。
 */
export async function dispatchAndExecuteTask(job: EventJob, mkToIgnore: IgnoreRule | null): Promise<IgnoreRule | null> {
  const { type: eventType, detail } = job;
  const eventGroup = getEventGroup(eventType);
  const diagnosticId = job.diagnosticId ?? createEraDiagnosticId('era-task');
  const previousDiagnosticTask = getActiveEraDiagnosticTask();
  let message_id: number | null = null;
  let currentConsecutiveCount = 1;
  let taskOutcome: 'success' | 'error' = 'success';
  let currentPhase = 'start';
  let transactionIds: string[] = [];
  let syncIds: string[] = [];
  let finalizationError: unknown;
  let taskError: unknown;

  setActiveEraDiagnosticTask(diagnosticId);
  updateEraDiagnosticState('activeTask', {
    diagnosticId,
    eventType,
    eventGroup,
    currentPhase,
    startedAt: Date.now(),
  });
  const finishTaskWatchdog = startEraDiagnosticWatchdog({
    source: 'events-dispatcher',
    event: 'task',
    correlationId: diagnosticId,
    details: { eventType, eventGroup },
  });

  const runPhase = async <T>(phase: string, task: () => T | Promise<T>): Promise<T> => {
    if (job.writeContext && !isWriteContextCurrent(job.writeContext)) throw new Error('ERA 任务上下文已过期');
    currentPhase = phase;
    updateEraDiagnosticState('activeTask', {
      diagnosticId,
      eventType,
      eventGroup,
      currentPhase,
      message_id,
    });
    const finishPhase = startEraDiagnosticWatchdog({
      source: 'events-dispatcher',
      event: `phase:${phase}`,
      correlationId: diagnosticId,
      details: { eventType, eventGroup, message_id },
    });
    try {
      const result = await task();
      if (job.writeContext && !isWriteContextCurrent(job.writeContext)) throw new Error('ERA 任务上下文已过期');
      finishPhase('success');
      return result;
    } catch (error) {
      finishPhase('error', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };

  // 在每轮任务开始时，初始化操作记录器
  const actionsTaken = { rollback: false, apply: false, resync: false, api: false, apiWrite: false };
  const requestedApiWriteDetail = eventType === ERA_EVENT_EMITTER.API_WRITE
    ? detail as Partial<ApiWriteEventPayload> | undefined
    : undefined;
  const apiWriteTargetMessageId = Number.isInteger(requestedApiWriteDetail?.messageId)
    ? Number(requestedApiWriteDetail?.messageId)
    : undefined;
  let apiWriteTargetMessage: any = null;

  // 在 ensureMkForLatestMessage 之前观察状态，避免把 MK 补写误归因于 resync。
  if (eventGroup === 'SYNC') recordHistoryBranchMkAudit('era-sync-task-before-mk-ensure', eventType);

  try {
    if (eventGroup === 'API' && job.apiTarget !== undefined) {
      try {
        const target = job.apiTarget && getChatMessages(job.apiTarget.messageId, { include_swipes: true })
          ?.find(message => message.message_id === job.apiTarget!.messageId);
        if (!target || Number(target.swipe_id ?? 0) !== job.apiTarget!.swipeId ||
          !isWriteTargetVersionCurrent(job.apiTarget!.version, getMessageContent(target))) {
          throw new Error('ERA API 入队时的目标楼层或 swipe 已不可用');
        }
        if (!Number.isInteger(detail?.targetMessageId) && findLastAiMessage()?.message_id !== job.apiTarget!.messageId) {
          throw new Error('ERA API 入队时的最新 assistant 楼层已改变');
        }
      } catch (error) {
        if (error instanceof Error) Object.assign(error, { eraWriteNotApplied: true });
        throw error;
      }
    }
    // **前置保障**: 确保最新消息有 MK 并设置日志上下文。
    const {
      mk,
      message_id: msgId,
      isNewKey,
    } = await runPhase('ensure-api-target-or-latest-message-mk', async () => {
      if (apiWriteTargetMessageId === undefined) {
        return ensureMkForLatestMessage();
      }

      const targetMessage = getChatMessages(apiWriteTargetMessageId, { include_swipes: true })?.[0];
      if (
        !targetMessage ||
        targetMessage.message_id !== apiWriteTargetMessageId ||
        targetMessage.role !== 'assistant'
      ) {
        throw new Error(
          `API 变量写入指定的 assistant 楼层 ${apiWriteTargetMessageId} 不存在，已拒绝回退到最新楼层。`,
        );
      }

      apiWriteTargetMessage = targetMessage;
      const ensured = await ensureMessageKey(targetMessage);
      return {
        mk: ensured.mk,
        message_id: targetMessage.message_id,
        isNewKey: ensured.isNew,
      };
    });
    logContext.mk = mk;
    message_id = msgId;

    // 如果 ensureMkForLatestMessage 刚刚注入了一个新的 MK，就创建或更新忽略规则。
    if (isNewKey && mk) {
      mkToIgnore = {
        mk: mk,
        ignoreCount: RENDER_EVENTS_TO_IGNORE_AFTER_MK_INJECTION,
      };
    }

    // **核心优化**: 检查并处理由 MK 注入触发的冗余渲染事件。
    const { shouldSkip, newIgnoreRule } = handleRedundantRenderEvent(eventType, mk, mkToIgnore);
    mkToIgnore = newIgnoreRule; // 更新忽略规则的状态
    if (shouldSkip) {
      // 如果事件被忽略，则直接返回，不更新连续处理计数
      return mkToIgnore;
    }

    logger.log('dispatchAndExecuteTask', `执行任务: ${eventType} (分组: ${eventGroup})`);

    // **任务分发**
    logger.debug('dispatchAndExecuteTask - task dispatch', `分发事件: ${eventType}`, { detail, eventGroup });
    if (eventGroup === 'WRITE') {
      if (eventType === ERA_EVENT_EMITTER.API_WRITE) {
        actionsTaken.apiWrite = true;
        const apiWriteDetail = detail as Partial<ApiWriteEventPayload> | undefined;
        transactionIds = Array.from(
          new Set([
            ...(Array.isArray(apiWriteDetail?.transactionIds)
              ? apiWriteDetail.transactionIds.filter(id => typeof id === 'string' && id.trim() !== '')
              : []),
            ...(typeof apiWriteDetail?.transactionId === 'string' && apiWriteDetail.transactionId.trim() !== ''
              ? [apiWriteDetail.transactionId]
              : []),
          ]),
        );
      }

      const msg = apiWriteTargetMessage ?? getChatMessages(-1, { include_swipes: true })?.[0];
      const latestMessage = getChatMessages(-1, { include_swipes: true })?.[0];
      const isHistoricalApiWrite = eventType === ERA_EVENT_EMITTER.API_WRITE &&
        apiWriteTargetMessageId !== undefined &&
        latestMessage?.message_id !== apiWriteTargetMessageId;

      if (isHistoricalApiWrite) {
        // 目标楼层已不是聊天末尾时，必须全量回滚并重放历史，
        // 否则后续楼层对同一变量的修改会覆盖/污染这次总结写回。
        await runPhase('resync-targeted-api-write', () => resyncStateOnHistoryChange(true));
        actionsTaken.resync = true;
      } else {
        // 关键：写入前先回滚目标楼层，确保操作的幂等性。
        if (msg) {
          const MK = readMessageKey(msg);
          if (MK) {
            await runPhase('rollback-target-message', () => rollbackByMk(MK, true));
            actionsTaken.rollback = true;
          }
        }
        await runPhase('apply-variable-blocks', () => ApplyVarChange());
        actionsTaken.apply = true;
      }

      // 在变量写入完成后，强制重新渲染消息以触发宏
      forceRenderRecentMessages();
    } else if (eventGroup === 'SYNC') {
      logger.debug('dispatchAndExecuteTask - task dispatch', `事件 ${eventType} 触发状态同步流程...`);
      const isFullSync = eventType === 'manual_full_sync';
      // 提取调用方在 detail 中携带的同步请求 ID，处理完成后原样通过 era:writeDone 回传，
      // 供外部脚本区分"自己发起的同步"与其他 SYNC（例如 chat_changed）产生的 resync 信号。
      syncIds = collectSyncIdsFromDetail(detail);
      await runPhase('resync-history', () => resyncStateOnHistoryChange(isFullSync));
      recordHistoryBranchMkAudit('era-sync-task-after-resync', eventType);
      actionsTaken.resync = true;
      // 在同步完成后，强制重新渲染消息以触发宏
      forceRenderRecentMessages();
    } else if (eventGroup === 'API') {
      // MK 确保步骤是异步的，完成后重新读取目标，防止同 swipe 原位替换。
      if (job.apiTarget !== undefined) {
        const target = job.apiTarget && getChatMessages(job.apiTarget.messageId, { include_swipes: true })
          ?.find(message => message.message_id === job.apiTarget!.messageId);
        if (!target || Number(target.swipe_id ?? 0) !== job.apiTarget!.swipeId ||
          !isWriteTargetVersionCurrent(job.apiTarget!.version, getMessageContent(target)) ||
          (!Number.isInteger(detail?.targetMessageId) && findLastAiMessage()?.message_id !== job.apiTarget!.messageId)) {
          throw new Error('ERA API 目标在准备期间已改变');
        }
      }
      actionsTaken.api = true;
      // API 事件是“即发即忘”的，同步调用处理器将任务推入 api.ts 的队列后立即返回，不阻塞事件队列。
      if (eventType === ERA_API_EVENTS.INSERT_BY_OBJECT) insertByObject(detail);
      else if (eventType === ERA_API_EVENTS.UPDATE_BY_OBJECT) updateByObject(detail);
      else if (eventType === ERA_API_EVENTS.INSERT_BY_PATH) insertByPath(detail.path, detail.value);
      else if (eventType === ERA_API_EVENTS.UPDATE_BY_PATH) updateByPath(detail.path, detail.value);
      else if (eventType === ERA_API_EVENTS.DELETE_BY_OBJECT) deleteByObject(detail);
      else if (eventType === ERA_API_EVENTS.DELETE_BY_PATH) deleteByPath(detail.path);
      else if (eventType === ERA_API_EVENTS.TRANSACTION_BY_OBJECT) transactionByObject(detail);
    } else if (eventGroup === 'UPDATE_MK_ONLY') {
      // 监听此事件仅用于为用户消息创建 MK。
      await runPhase('update-selected-mk-only', () => updateLatestSelectedMk());
    }
  } catch (error) {
    taskOutcome = 'error';
    taskError = error;
    recordEraDiagnosticError(
      'events-dispatcher',
      'task-body-error',
      error,
      {
        eventType,
        eventGroup,
        currentPhase,
        message_id,
        actionsTaken,
      },
      diagnosticId,
    );
    logger.error('dispatchAndExecuteTask', `事件 ${eventType} 处理异常: ${error}`, error);
  } finally {
    try {
      // 仅当本轮处理中实际执行了 ERA 核心操作时，才校准并广播事件
      // --- 3. 触发写入完成事件 ---
      if (taskOutcome === 'success' && (actionsTaken.rollback || actionsTaken.apply || actionsTaken.resync)) {
        // **后置保障**: 强制校准 `SelectedMks` 的最新记录。
        await runPhase('finalize-selected-mk', () => updateLatestSelectedMk());

        // **只有在事件实际执行了写入/同步操作时，才更新连续处理计数**
        const mk = logContext.mk;
        if (mk && consecutiveMkState && consecutiveMkState.mk === mk) {
          logger.debug(
            'dispatchAndExecuteTask',
            `连续处理写入/同步操作的 MK: ${mk}。旧计数: ${consecutiveMkState.count}，新计数: ${consecutiveMkState.count + 1}`,
          );
          consecutiveMkState.count++;
        } else {
          logger.debug(
            'dispatchAndExecuteTask',
            `新的写入/同步操作的 MK: ${mk}。重置计数为 1。前一个 MK 是: ${consecutiveMkState?.mk}`,
          );
          consecutiveMkState = { mk: mk, count: 1 };
        }
        currentConsecutiveCount = consecutiveMkState.count;

        // 在所有操作（包括校准）完成后，获取最新状态并广播事件
        if (logContext.mk && message_id !== null) {
          if (job.writeContext && !isWriteContextCurrent(job.writeContext)) throw new Error('ERA 任务上下文已过期');
          const { meta: metaData, stat: statData } = getEraData();
          const selectedMks = _.get(metaData, SEL_PATH, []);
          const editLogs = _.get(metaData, LOGS_PATH, {});
          const statWithoutMeta = removeMetaFields(statData);

          currentPhase = 'emit-write-done';
          recordEraDiagnostic(
            'events-dispatcher',
            'write-done-ready',
            {
              eventType,
              eventGroup,
              message_id,
              mk: logContext.mk,
              actionsTaken,
              selectedMksCount: Array.isArray(selectedMks) ? selectedMks.length : null,
              editLogCount: _.isObject(editLogs) ? Object.keys(editLogs).length : null,
              consecutiveProcessingCount: currentConsecutiveCount,
            },
            diagnosticId,
          );
          emitWriteDoneEvent({
            mk: logContext.mk,
            message_id: message_id,
            actions: actionsTaken,
            selectedMks: selectedMks,
            editLogs: editLogs,
            stat: statData,
            statWithoutMeta: statWithoutMeta,
            consecutiveProcessingCount: currentConsecutiveCount,
            ...(transactionIds.length > 0 ? { transactionIds } : {}),
            ...(transactionIds.length === 1 ? { transactionId: transactionIds[0] } : {}),
            ...(syncIds.length > 0 ? { syncIds } : {}),
          });
        }
      }

      // 清理日志上下文，为下一个事件做准备
      logContext.mk = '';

      // **节流**: 在每个独立任务后都进行短暂等待，确保酒馆底层有时间完成其异步操作。
      //暂时取消等待逻辑，提高即时性。
      //await new Promise(resolve => setTimeout(resolve, 50));
    } catch (error) {
      taskOutcome = 'error';
      recordEraDiagnosticError(
        'events-dispatcher',
        'task-finalize-error',
        error,
        {
          eventType,
          eventGroup,
          currentPhase,
          message_id,
          actionsTaken,
        },
        diagnosticId,
      );
      finalizationError = error;
    } finally {
      logContext.mk = '';
      finishTaskWatchdog(taskOutcome, {
        eventType,
        eventGroup,
        currentPhase,
        message_id,
        actionsTaken,
      });
      updateEraDiagnosticState('activeTask', null);
      setActiveEraDiagnosticTask(previousDiagnosticTask);
    }
  }

  if (finalizationError) {
    throw finalizationError;
  }
  if (taskOutcome === 'error') {
    throw taskError;
  }

  return mkToIgnore;
}
