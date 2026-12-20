// ================================================================================
// ERA 事件系统 - 事件操作模块 (第1部分)
// ================================================================================
// 包含: 批量初始化、批量开始、批量完成、批量结束事件

import {
  CONFIG,
  log,
  logError,
  logSuccess,
  logWarning,
  getEndTime,
  hasParticipationEntry,
  getParticipationEntry,
  getEventMetadata,
  buildInvalidParticipationDeletePatch,
  buildParticipationDeletePatch,
  isDebutEvent,
  normalizeOrdinaryEventReference,
  calculateTimeOffset,
  getEventDurationHours,
  formatDate,
  compareTime,
  debugGroup,
  debugGroupCollapsed,
  debugGroupEnd,
  isDebugEnabled,
} from './era-utils.js';

import { isTimeForEvent, isTimeAfterEventEnd, isEventStartLocationSatisfied } from './era-event-checker.js';
import { writeEraTransaction } from './era-write-helper.js';
import { buildParticipantEntryPlan } from './era-participant-entry.js';
import { buildDebutShellRecoveryPatch, isDebutShellRecoveryApplied } from './era-debut-shell.js';
import { isSameLocationScope } from '../shared/locationPath.js';
import { EVENT_KIND, parseCanonicalEventKey } from '../shared/eventKey.js';
import { buildPlayerRewardOperations, encounterSkillSet, normalizePlayerRewards } from './era-encounter-rewards.js';
import {
  getEventSummary,
  buildWorldEventRecord,
  buildWorldEventArchivePatch,
  isOrdinaryWorldEvent,
  syncParticipationOutcomeStates,
} from './era-world-events.js';
import { writeDirectChatTransaction } from '../shared/directVariableWrite';
import { isWorldEventRecord } from '../shared/worldEventContext';
import { notifyEvent } from './era-notifications.js';
import { captureTaskGuard } from './era-task-context.js';
import { sortUnstartedEventsByTrigger } from './era-event-scheduler.js';
import {
  getSingleConditionTimeAnchor,
  isPureTimeTrigger,
  normalizeBranchMarkers,
  normalizeFollowupEvents,
} from './era-event-schema.js';

const EVENT_DIFF_ACTIONS = ['insert', 'update', 'delete'];
const followupReferenceIndexCache = new WeakMap();

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value));
}

function applyOpeningObjectPatch(target, action, patch) {
  if (!isPlainObject(patch)) return;

  const apply = (node, nodePatch, operation) => {
    if (!isPlainObject(nodePatch)) return;
    for (const [key, value] of Object.entries(nodePatch)) {
      if (operation === 'insert') {
        if (node[key] === undefined) node[key] = cloneJson(value);
        else if (isPlainObject(node[key]) && isPlainObject(value)) apply(node[key], value, operation);
      } else if (operation === 'update') {
        if (node[key] === undefined) continue;
        if (isPlainObject(node[key]) && isPlainObject(value)) apply(node[key], value, operation);
        else node[key] = cloneJson(value);
      } else if (operation === 'delete') {
        if (node[key] === undefined) continue;
        if (isPlainObject(node[key]) && isPlainObject(value) && Object.keys(value).length > 0)
          apply(node[key], value, operation);
        else delete node[key];
      } else {
        node[key] = cloneJson(value);
      }
    }
  };

  apply(target, patch, action);
}

function applyOpeningCharacterDelta(statData, eventData, eventName, gameTime) {
  if (!isPlainObject(statData.角色数据)) statData.角色数据 = {};

  for (const action of EVENT_DIFF_ACTIONS) {
    const delta = eventData?.[action];
    if (!isPlainObject(delta)) continue;
    for (const [characterName, characterPatch] of Object.entries(delta)) {
      if (characterName === 'user数据') continue;
      if (action !== 'insert' && !statData.角色数据[characterName]) {
        logWarning(`开局历史事件 ${eventName} 的角色 ${characterName} 不存在，跳过 ${action}`);
        continue;
      }
      if (!isPlainObject(statData.角色数据[characterName])) statData.角色数据[characterName] = {};
      const normalizedPatch = normalizeCharacterDeltaForEvent(
        characterPatch,
        eventName,
        gameTime,
        action !== 'delete',
      );
      applyOpeningObjectPatch(statData.角色数据[characterName], action, normalizedPatch);
    }
  }
}

function applyOpeningDebutDelta(statData, eventData, eventName, gameTime) {
  if (!isPlainObject(statData.角色数据)) statData.角色数据 = {};
  for (const [characterName, characterPatch] of Object.entries(eventData?.insert || {})) {
    if (!isPlainObject(statData.角色数据[characterName])) statData.角色数据[characterName] = {};
    const normalizedPatch = normalizeCharacterDeltaForEvent(characterPatch, eventName, gameTime);
    applyOpeningObjectPatch(statData.角色数据[characterName], 'insert', normalizedPatch);
    log(`[开局登场] 添加角色 ${characterName} (${eventName})`);
  }
}

function resolveEventReference(sourceEventName, targetEventName, eventDefinitions) {
  void sourceEventName;
  void eventDefinitions;
  return normalizeOrdinaryEventReference(targetEventName);
}

function addValueToSetMap(map, key, value) {
  if (!key || !value) return;

  if (!map.has(key)) {
    map.set(key, new Set());
  }

  map.get(key).add(value);
}

function getFollowupReferenceIndex(eventDefinitions) {
  if (followupReferenceIndexCache.has(eventDefinitions)) {
    return followupReferenceIndexCache.get(eventDefinitions);
  }

  const sourceToTargets = new Map();
  const clueKeysByTargetKey = new Map();

  for (const [sourceEventName, eventData] of Object.entries(eventDefinitions)) {
    const followupInfo = eventData?.后续事件;
    if (!followupInfo) continue;

    const targets = new Set();
    for (const targetReference of Object.keys(normalizeFollowupEvents(followupInfo))) {
      const targetEventKey = resolveEventReference(sourceEventName, targetReference, eventDefinitions);
      if (!eventDefinitions[targetEventKey]) continue;
      targets.add(targetEventKey);
      // New clues use the target key. The source key is retained only so old
      // saves can remove their legacy clue when the target is joined.
      addValueToSetMap(clueKeysByTargetKey, targetEventKey, targetEventKey);
      addValueToSetMap(clueKeysByTargetKey, targetEventKey, sourceEventName);
    }
    if (targets.size > 0) sourceToTargets.set(sourceEventName, targets);
  }

  const index = {
    sourceToTargets,
    clueKeysByTargetKey,
  };
  followupReferenceIndexCache.set(eventDefinitions, index);
  return index;
}

export function getValidEventPredecessors(eventName, eventDefinitions) {
  return [];
}

export function areEventPredecessorsCompleted(eventName, eventDefinitions, completedEvents) {
  return true;
}

export function buildActualEventWindow(eventData, currentTime, earlyStart = false) {
  const plannedStart = getSingleConditionTimeAnchor(eventData?.触发条件);
  const plannedEnd = getEndTime(eventData || {});
  const durationHours = getEventDurationHours(eventData);
  if (eventData?.事件持续时间 && currentTime && durationHours !== null) {
    return {
      startTime: cloneJson(currentTime),
      endTime: calculateTimeOffset(currentTime, { 时: durationHours }),
    };
  }
  if (!earlyStart || !currentTime || !plannedEnd) {
    return { startTime: plannedStart, endTime: plannedEnd };
  }

  return {
    startTime: cloneJson(currentTime),
    endTime: durationHours === null ? plannedEnd : calculateTimeOffset(currentTime, { 时: durationHours }),
  };
}

export function resolveActualEventWindow(eventData, actualEndTime) {
  const plannedEnd = getEndTime(eventData || {});
  const endTime = actualEndTime || plannedEnd;
  const durationHours = getEventDurationHours(eventData);
  if (!endTime || durationHours === null) {
    return { startTime: getSingleConditionTimeAnchor(eventData?.触发条件), endTime };
  }

  const endMatchesPlan = JSON.stringify(endTime) === JSON.stringify(plannedEnd);
  return {
    startTime:
      endMatchesPlan && !eventData?.事件持续时间
        ? getSingleConditionTimeAnchor(eventData?.触发条件)
        : calculateTimeOffset(endTime, { 时: -durationHours }),
    endTime,
  };
}

function normalizeEventRecordName(sourceEventName, recordName) {
  return normalizeOrdinaryEventReference(recordName, sourceEventName);
}

const BIOGRAPHY_DATE_PREFIX_RE =
  /^[（(](?:(?:\d{3,4}\.\d{1,2}\.\d{1,2})(?:\s*[~～—–-]\s*\d{3,4}\.\d{1,2}\.\d{1,2})?|旧记录时间不详|时间不详)[）)]\s*/;

function formatBiographyDatePrefix(gameTime) {
  if (!isPlainObject(gameTime)) return '（旧记录时间不详）';

  const year = Number(gameTime.年);
  const month = Number(gameTime.月);
  const day = Number(gameTime.日);
  if (
    !Number.isInteger(year) || year < 100 || year > 9999 ||
    !Number.isInteger(month) || month < 1 || month > 12 ||
    !Number.isInteger(day) || day < 1 || day > 30
  ) {
    return '（旧记录时间不详）';
  }

  return `（${year}.${month}.${day}）`;
}

/**
 * 事件结算时优先使用该事件实际保存的结束时间，而不是可能已经推进到更晚日期的世界时钟。
 * 历史事件没有“进行中”记录时退回事件定义的结束时间，最后才退回当前世界时间。
 */
export function resolveEventSettlementGameTime(eventName, eventData, statData) {
  const candidates = [
    statData?.事件系统?.进行中事件?.[eventName],
    statData?.世界事件?.[eventName]?.时间,
    getEndTime(eventData || {}),
    statData?.世界信息?.时间,
  ];
  return candidates.find(candidate => formatBiographyDatePrefix(candidate) !== '（旧记录时间不详）')
    || candidates[0]
    || undefined;
}

function normalizeBiographyExperienceValue(value, gameTime) {
  if (typeof value !== 'string' || !value.trim()) return value;

  const trimmed = value.trim();
  if (BIOGRAPHY_DATE_PREFIX_RE.test(trimmed)) return value;
  return `${formatBiographyDatePrefix(gameTime)}${trimmed}`;
}

function normalizeLegacyBiographyText(value, gameTime) {
  return value.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    return normalizeBiographyExperienceValue(line, gameTime);
  }).join('\n');
}

export function normalizeCharacterDeltaForEvent(delta, eventName, gameTime, normalizeBiographyDates = true) {
  const normalizedDelta = cloneJson(delta || {});
  const biography = normalizedDelta?.人物经历;

  if (typeof biography === 'string') {
    if (normalizeBiographyDates) {
      normalizedDelta.人物经历 = normalizeLegacyBiographyText(biography, gameTime);
    }
    return normalizedDelta;
  }

  if (!isPlainObject(biography)) {
    return normalizedDelta;
  }

  const normalizedExperiences = {};
  for (const [recordName, recordValue] of Object.entries(biography)) {
    normalizedExperiences[normalizeEventRecordName(eventName, recordName)] = normalizeBiographyDates
      ? normalizeBiographyExperienceValue(recordValue, gameTime)
      : recordValue;
  }
  normalizedDelta.人物经历 = normalizedExperiences;
  return normalizedDelta;
}

function mergePlainObject(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    if (isPlainObject(target[key]) && isPlainObject(value)) {
      mergePlainObject(target[key], value);
    } else {
      target[key] = cloneJson(value);
    }
  }
  return target;
}

function mergeCharacterDeltaForEvent(target, source, eventName, gameTime) {
  return mergePlainObject(target, normalizeCharacterDeltaForEvent(source, eventName, gameTime));
}

function isEmptyPlainObject(value) {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

// ERA 的 insertByObject 不能覆盖已存在的叶子路径。事件结算重试或同一事件的
// 多来源差分命中既有经历时，把真正新增的叶子保留为 insert，把不同值转为 update，
// 相同值则跳过，从而让差分重放保持幂等。
function splitInsertPatchAgainstExisting(patch, existingValue) {
  const insert = {};
  const update = {};
  for (const [key, value] of Object.entries(patch || {})) {
    const existingChild = isPlainObject(existingValue) ? existingValue[key] : undefined;
    if (existingChild === undefined) {
      insert[key] = cloneJson(value);
      continue;
    }
    if (isPlainObject(value) && isPlainObject(existingChild)) {
      const nested = splitInsertPatchAgainstExisting(value, existingChild);
      if (!isEmptyPlainObject(nested.insert)) insert[key] = nested.insert;
      if (!isEmptyPlainObject(nested.update)) update[key] = nested.update;
      continue;
    }
    if (JSON.stringify(existingChild) !== JSON.stringify(value)) {
      update[key] = cloneJson(value);
    }
  }
  return { insert, update };
}

function getParticipationActionDiff(participationEntry, actionKey) {
  if (!isPlainObject(participationEntry)) {
    return {};
  }

  const diff = participationEntry[actionKey];
  return isPlainObject(diff) ? diff : {};
}

function getInitialParticipationActionDiff(eventData, actionKey, eventName) {
  const delta = eventData?.[actionKey];
  if (!isPlainObject(delta)) return {};

  return Object.fromEntries(
    Object.entries(delta).filter(([name]) => name !== 'user数据').map(([characterName, characterDelta]) => [
      characterName,
      // 这里只快照参与事件的差分，不写入角色数据；等事件结算时再按该事件实际结束日期补齐前缀。
      normalizeCharacterDeltaForEvent(characterDelta, eventName, undefined, false),
    ]),
  );
}

function mergeEventActionDelta(mergedDiff, actionKey, delta, eventName, statData, gameTime, sourceLabel) {
  if (!isPlainObject(delta) || Object.keys(delta).length === 0) {
    return;
  }

  for (const charName in delta) {
    if (charName === 'user数据') continue;
    const characterExists = !!statData.角色数据?.[charName];
    const willExistAfterInsert = actionKey !== 'insert' && !!mergedDiff.insert?.[charName];
    if (actionKey !== 'insert' && !characterExists && !willExistAfterInsert) {
      logWarning(`角色 ${charName} 不存在，跳过 ${sourceLabel} ${actionKey}`);
      continue;
    }

    const normalizedPatch = normalizeCharacterDeltaForEvent(
      delta[charName],
      eventName,
      gameTime,
      actionKey !== 'delete',
    );
    if (actionKey === 'insert' && characterExists) {
      const split = splitInsertPatchAgainstExisting(normalizedPatch, statData.角色数据[charName]);
      if (!isEmptyPlainObject(split.insert)) {
        if (!mergedDiff.insert[charName]) mergedDiff.insert[charName] = {};
        mergePlainObject(mergedDiff.insert[charName], split.insert);
      }
      if (!isEmptyPlainObject(split.update)) {
        if (!mergedDiff.update[charName]) mergedDiff.update[charName] = {};
        mergePlainObject(mergedDiff.update[charName], split.update);
      }
      log(`[INSERT] 已按既有路径拆分角色差分: ${charName} (${sourceLabel})`);
      continue;
    }
    if (!mergedDiff[actionKey][charName]) {
      mergedDiff[actionKey][charName] = {};
    }
    mergePlainObject(mergedDiff[actionKey][charName], normalizedPatch);
    log(
      `[${actionKey.toUpperCase()}] 准备${actionKey === 'delete' ? '删除' : '修改'}角色: ${charName} (${sourceLabel})`,
    );
  }
}

// ==================== 开局事件状态单事务初始化 ====================
export async function initializeEventList(eventDefinitions, options = {}) {
  const assertContext = captureTaskGuard();
  const eventNames = Object.keys(eventDefinitions || {});
  if (eventNames.length === 0) {
    return { initialized: true, added: 0, committed: false };
  }

  const rootBootstrap = options.rootBootstrap === true;
  let result = { initialized: false, added: 0, committed: false, eventNames: [] };

  await writeDirectChatTransaction(
    variables => {
      if (!variables?.stat_data?.世界信息?.时间) {
        throw new Error('无法初始化事件：stat_data.世界信息.时间尚未落库');
      }

      const statData = variables.stat_data;
      const currentTime = statData.世界信息.时间;
      statData.事件系统 = isPlainObject(statData.事件系统) ? statData.事件系统 : {};
      statData.事件系统.未发生事件 = isPlainObject(statData.事件系统.未发生事件) ? statData.事件系统.未发生事件 : {};
      statData.事件系统.进行中事件 = isPlainObject(statData.事件系统.进行中事件) ? statData.事件系统.进行中事件 : {};
      statData.事件系统.已完成事件 = isPlainObject(statData.事件系统.已完成事件) ? statData.事件系统.已完成事件 : {};
      statData.事件系统.已失效事件 = isPlainObject(statData.事件系统.已失效事件) ? statData.事件系统.已失效事件 : {};
      statData.世界事件 = isPlainObject(statData.世界事件) ? statData.世界事件 : {};
      statData.前端变量 = isPlainObject(statData.前端变量) ? statData.前端变量 : {};

      const sparseFuture = options.sparseFuture === true;
      const legacyUnstartedKeys = Object.keys(statData.事件系统.未发生事件);
      const knownEventKeys = new Set([
        ...legacyUnstartedKeys,
        ...Object.keys(statData.事件系统.进行中事件),
        ...Object.keys(statData.事件系统.已完成事件),
        ...Object.keys(statData.事件系统.已失效事件),
      ]);

      const checkpoint = rootBootstrap && options.applyCheckpoint === true ? options.checkpoint : null;
      if (checkpoint && Array.isArray(checkpoint.completedRuntimeKeys)) {
        for (const runtimeKey of checkpoint.completedRuntimeKeys) {
          statData.事件系统.已完成事件[runtimeKey] = 0;
          // A checkpoint already contains the effects of these events (and,
          // when present, a character snapshot).  Treat them as known before
          // planning new entries so opening initialization cannot replay their
          // character diffs on top of the snapshot.
          knownEventKeys.add(runtimeKey);
        }
      }
      if (checkpoint && isPlainObject(checkpoint.characterState)) {
        statData.角色数据 = isPlainObject(statData.角色数据) ? statData.角色数据 : {};
        for (const [characterName, characterState] of Object.entries(checkpoint.characterState)) {
          statData.角色数据[characterName] = cloneJson(characterState);
        }
      } else if (checkpoint && Array.isArray(checkpoint.operations)) {
        for (const operation of checkpoint.operations) {
          for (const action of EVENT_DIFF_ACTIONS) {
            applyOpeningObjectPatch(statData.角色数据 || (statData.角色数据 = {}), action, operation?.[action]);
          }
        }
      }

      // 只有新游戏根初始化可以把世界书时间线物化为当前楼层状态。
      // 已有聊天（包括 CHAT_CHANGED 和历史树检出）只能补齐 schema/调度缓存，
      // 不能在当前楼层追补过去本应发生在历史楼层的开始、完成、归档或角色差分。
      const newEvents = rootBootstrap ? eventNames.filter(eventName => !knownEventKeys.has(eventName)) : [];

      if (rootBootstrap && sparseFuture) {
        statData.事件系统.未发生事件 = {};
      }

      const justStartedEvents = [];
      for (const eventName of newEvents) {
        const eventData = eventDefinitions[eventName];
        const endTime = getEndTime(eventData);
        const expired = endTime && isTimeAfterEventEnd(currentTime, endTime);
        const conditional = !isPureTimeTrigger(eventData?.触发条件);
        const due = isTimeForEvent(currentTime, eventData, eventName, statData, eventDefinitions);
        const locationSatisfied = isEventStartLocationSatisfied(eventData, statData.user数据?.所在位置);

        if (expired && conditional) {
          statData.事件系统.已失效事件[eventName] = cloneJson(endTime);
          continue;
        }

        if (!expired && (!due || !locationSatisfied)) {
          if (!sparseFuture) {
            statData.事件系统.未发生事件[eventName] = cloneJson(eventData.触发条件);
          }
          continue;
        }

        if (!expired && due && locationSatisfied && !isDebutEvent(eventData)) {
          const actualEndTime = buildActualEventWindow(eventData, currentTime, false).endTime;
          statData.事件系统.进行中事件[eventName] = cloneJson(actualEndTime);
          justStartedEvents.push(eventName);
          continue;
        }

        statData.事件系统.已完成事件[eventName] = 0;
        const biographyTime = endTime || getSingleConditionTimeAnchor(eventData?.触发条件) || currentTime;
        if (isDebutEvent(eventData)) {
          applyOpeningDebutDelta(statData, eventData, eventName, biographyTime);
        } else {
          applyOpeningCharacterDelta(statData, eventData, eventName, biographyTime);
          if (!isWorldEventRecord(statData.世界事件[eventName])) {
            statData.世界事件[eventName] = buildWorldEventRecord(eventData, undefined, endTime);
          }
        }
      }

      // 仅根开局初次启动的事件执行入场，已存在的事件不重放人物移动。
      const rootClaims = {};
      for (const eventName of justStartedEvents) {
        const plan = buildParticipantEntryPlan({
          eventName, eventData: eventDefinitions[eventName],
          characters: statData.角色数据, claimedCharacters: rootClaims,
        });
        for (const [name, patch] of Object.entries(plan.locationUpdates)) {
          Object.assign(statData.角色数据[name], patch);
        }
      }
      if (sparseFuture) {
        statData.前端变量.事件调度状态 = {
          schemaVersion: 1,
          manifestHash: options.manifestHash || '',
          lastCheckedTime: cloneJson(currentTime),
        };
      }

      result = {
        initialized: true,
        added: newEvents.length,
        committed: newEvents.length > 0,
        eventNames: newEvents,
        futureEventNames: newEvents.filter(
          eventName =>
            !Object.prototype.hasOwnProperty.call(statData.事件系统.进行中事件, eventName) &&
            !Object.prototype.hasOwnProperty.call(statData.事件系统.已完成事件, eventName) &&
            !Object.prototype.hasOwnProperty.call(statData.事件系统.已失效事件, eventName),
        ),
      };
      return variables;
    },
    'initialize-opening-event-state',
    { operation: 'replace', refreshHint: 'character-data', assertContext },
  );

  assertContext();
  const verifiedVariables = await getVariables({ type: 'chat' });
  assertContext();
  const verifiedSystem = verifiedVariables?.stat_data?.事件系统 || {};
  const persisted = result.eventNames.every(
    eventName =>
      result.futureEventNames?.includes(eventName) ||
      Object.prototype.hasOwnProperty.call(verifiedSystem.未发生事件 || {}, eventName) ||
      Object.prototype.hasOwnProperty.call(verifiedSystem.进行中事件 || {}, eventName) ||
      Object.prototype.hasOwnProperty.call(verifiedSystem.已完成事件 || {}, eventName) ||
      Object.prototype.hasOwnProperty.call(verifiedSystem.已失效事件 || {}, eventName),
  );
  if (!persisted) {
    throw new Error('开局事件状态单事务提交后校验失败');
  }

  logSuccess(`开局事件初始化完成：处理 ${result.added} 个新事件，direct commit=${result.committed ? 1 : 0}`);
  return result;
}

/**
 * 后续事件相对平移属于可回溯的剧情状态，必须写入当前楼的 ERA EditLog。
 * 显示顺序由读取方 sortUnstartedEventsByTrigger() 负责，不能为了排序
 * direct replace 整个“未发生事件”，否则历史分支无法撤销后续楼层的修改。
 */
export async function persistRelativeEventRebase(deferredConditions) {
  const entries = Object.entries(deferredConditions || {});
  if (entries.length === 0) return false;

  const variables = await getVariables({ type: 'chat' });
  const statData = variables?.stat_data;
  if (!statData) throw new Error('无法写入相对事件时间：缺少 stat_data');
  const existing = isPlainObject(statData.事件系统?.未发生事件)
    ? statData.事件系统.未发生事件 : {};

  const deleted = {};
  const inserted = {};
  for (const [eventName, condition] of entries) {
    if (JSON.stringify(existing[eventName]) === JSON.stringify(condition)) continue;
    // 相对时间条件可能增加/删除字段，VariableEdit 只能修改已有叶子，
    // 因此通过同一个 ERA 事务里的 Delete→Insert 原子替换该事件对象。
    // 两步都会产生逆向日志，完整恢复原条件及其字段。
    if (Object.prototype.hasOwnProperty.call(existing, eventName)) deleted[eventName] = {};
    inserted[eventName] = cloneJson(condition);
  }

  const operations = [];
  if (Object.keys(deleted).length > 0) {
    operations.push({ type: 'delete', payload: { 事件系统: { 未发生事件: deleted } } });
  }
  if (Object.keys(inserted).length > 0) {
    operations.push({ type: 'insert', payload: { 事件系统: { 未发生事件: inserted } } });
  }
  if (operations.length === 0) return false;

  const committed = await writeEraTransaction(operations, `rebase-relative-events-${entries.length}`);
  if (!committed) throw new Error('ERA 相对事件时间平移事务未确认，不得视为已落库');
  return true;
}

// 开局初始化已统一走上方的单事务规划器；旧的多写入实现已移除。

/** 仅将同一回目的首个普通事件与 00-人物登场绑定；00 仍保留独立时间触发。 */
export function getPairedDebutEventName(eventName, eventDefinitions) {
  const descriptor = parseCanonicalEventKey(eventName);
  if (descriptor?.kind !== EVENT_KIND.ORDINARY || descriptor.sequence !== '01') return null;
  const debutName = `${descriptor.series}${descriptor.chapter}00-人物登场`;
  return eventDefinitions?.[debutName] ? debutName : null;
}

/** 事件开启和 NPC 入场使用相同 ERA 事务，永不在后续检查重新传送。 */
export function buildEventStartParticipantOperations(eventNames, eventDefinitions, characters) {
  const claimedCharacters = {}, locationUpdates = {}, locationInserts = {};
  for (const eventName of [...new Set(eventNames)]) {
    const data = eventDefinitions[eventName];
    if (!data || isDebutEvent(data)) continue;
    const plan = buildParticipantEntryPlan({ eventName, eventData: data, characters, claimedCharacters });
    for (const name of plan.missingCharacters) {
      const message = `事件 ${eventName} NPC ${name} 尚未登场；请核查人物登场定义或跨回目依赖`;
      if (getPairedDebutEventName(eventName, eventDefinitions)) logError(message);
      else logWarning(message);
    }
    for (const conflict of plan.conflicts) logWarning(`NPC ${conflict.人物} 同批已进入 ${conflict.当前事件}，不重复移动`);
    for (const [name, patch] of Object.entries(plan.locationUpdates)) {
      const character = characters?.[name];
      if (character && Object.prototype.hasOwnProperty.call(character, '所在位置')) {
        locationUpdates[name] = patch;
      } else {
        locationInserts[name] = patch;
      }
    }
  }
  const operations = [];
  if (Object.keys(locationInserts).length) operations.push({ type: 'insert', payload: { 角色数据: locationInserts } });
  if (Object.keys(locationUpdates).length) operations.push({ type: 'update', payload: { 角色数据: locationUpdates } });
  return operations;
}

async function notifyPlayerEnteredEvents(eventNames, assertCurrentTask) {
  if (eventNames.length === 0) return;
  // 事务回读确认后先提示前端立即刷新真实事件投影，再展示入场通知。
  // 展示事件的监听失败不能反过来使已经提交的事件事务失败。
  try {
    await eventEmit('wuxia:event-admission-confirmed', { eventNames });
  } catch (error) {
    logWarning('参与已确认，但前端即时刷新信号未送达，等待正常写入完成事件兜底:', error);
  }
  assertCurrentTask();
  notifyEvent({
    kind: 'player-entered-event',
    level: 'warning',
    message: eventNames.length === 1
      ? `⚠️ 你已到达事件地点: ${eventNames[0]}！你的行为可能会改变事件的结局。`
      : `⚠️ 你已到达 ${eventNames.length} 个事件地点！你的行为可能会改变事件的结局。`,
    eventNames,
  });
}

// ==================== 批量开始事件 ====================
export async function batchStartEvents(eventNames, eventDefinitions, options = {}) {
  if (eventNames.length === 0) return;
  const assertCurrentTask = captureTaskGuard();

  debugGroup(`▶️ 批量开始事件 (${eventNames.length}个)`);

  try {
    // 1. 批量添加到"进行中"。提前到场事件保留原事件小时级时长，其他事件使用原定结束时间。
    const earlyEventNames = new Set(options.earlyEventNames || []);
    const 进行中事件对象 = Object.fromEntries(
      eventNames.map(name => [
        name,
        buildActualEventWindow(eventDefinitions[name], options.currentTime, earlyEventNames.has(name)).endTime,
      ]),
    );

    const insertPayload = {
      事件系统: {
        进行中事件: 进行中事件对象,
      },
    };

    // 2. 批量从"未发生"中删除
    const 未发生删除对象 = Object.fromEntries(eventNames.map(name => [name, {}]));

    const deletePayload = {
      事件系统: {
        未发生事件: 未发生删除对象,
      },
    };

    const startVars = await getVariables({ type: 'chat' });
    const startStat = startVars?.stat_data || {};
    const playerLocation = startStat.user数据?.所在位置;
    const startTime = options.currentTime || startStat.世界信息?.时间 || {};
    // 01 提前启动时，将本回目的 00 正式人物档案一起提交；不改变 00 自身到点触发。
    const pairedDebutNames = [...new Set(
      eventNames.map(name => getPairedDebutEventName(name, eventDefinitions)).filter(Boolean),
    )].filter(name => !Object.prototype.hasOwnProperty.call(startStat.事件系统?.已完成事件 || {}, name));
    const debutCharacterInserts = {};
    for (const debutName of pairedDebutNames) {
      const debutData = eventDefinitions[debutName];
      // manifest 的轻量定义只有 insert: {}，严禁把它误当成正式人物资料。
      if (!isPlainObject(debutData?.insert) || Object.keys(debutData.insert).length === 0) {
        throw new Error(`配套登场事件 ${debutName} 缺少完整人物档案，禁止启动 01`);
      }
      for (const [name, patch] of Object.entries(debutData.insert)) {
        if (!isPlainObject(patch)) throw new Error(`配套登场事件 ${debutName} 人物 ${name} 档案无效`);
        if (!debutCharacterInserts[name]) debutCharacterInserts[name] = {};
        mergeCharacterDeltaForEvent(debutCharacterInserts[name], patch, debutName, startTime);
      }
      未发生删除对象[debutName] = {};
    }
    const shellRecovery = buildDebutShellRecoveryPatch(startStat.角色数据, debutCharacterInserts);
    const projectedCharacters = cloneJson(startStat.角色数据 || {});
    applyOpeningObjectPatch(projectedCharacters, 'insert', debutCharacterInserts);
    applyOpeningObjectPatch(projectedCharacters, 'update', shellRecovery);
    if (pairedDebutNames.length > 0) {
      insertPayload.角色数据 = debutCharacterInserts;
      insertPayload.事件系统.已完成事件 = Object.fromEntries(pairedDebutNames.map(name => [name, 0]));
    }
    // 已在事件地点的玩家，与进行中状态、NPC 首次入场一同落库。
    // 已参与的旧记录不覆盖；玩家稍后抵达既有进行中事件仍由 playerJoinsEvents 处理。
    const joiningNames = [...new Set(eventNames)].filter(name =>
      eventDefinitions[name] &&
      !hasParticipationEntry(startStat.参与事件, name) &&
      isSameLocationScope(playerLocation, eventDefinitions[name].事件地点),
    );
    const participationPatch = Object.fromEntries(joiningNames.map(name => [
      name,
      buildPlayerParticipationEntry(name, eventDefinitions[name], startTime, 进行中事件对象[name]),
    ]));
    const npcOperations = buildEventStartParticipantOperations(
      eventNames, eventDefinitions, projectedCharacters,
    );
    const operations = [
      { type: 'insert', payload: insertPayload },
      ...(Object.keys(shellRecovery).length > 0
        ? [{ type: 'update', payload: { 角色数据: shellRecovery } }]
        : []),
      ...npcOperations,
      ...(joiningNames.length > 0
        ? [{ type: 'insert', payload: { 参与事件: participationPatch } }]
        : []),
      { type: 'delete', payload: deletePayload },
    ];
    const committed = await writeEraTransaction(operations, `batch-start-${eventNames.length}`);
    if (!committed) throw new Error('事件启动、人物入场及玩家参与未确认原子提交');

    // 真实 stat_data 是唯一真相；确认所有目标状态后才对外发通知。
    const verifyVars = await getVariables({ type: 'chat' });
    const verifyStat = verifyVars?.stat_data || {};
    const started = eventNames.every(name =>
      Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.进行中事件 || {}, name) &&
      !Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.未发生事件 || {}, name),
    );
    const joined = joiningNames.every(name => hasParticipationEntry(verifyStat.参与事件, name));
    const debutCompleted = pairedDebutNames.every(name =>
      Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.已完成事件 || {}, name) &&
      !Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.未发生事件 || {}, name),
    );
    const debutCharactersPresent = Object.keys(debutCharacterInserts).every(name =>
      isPlainObject(verifyStat.角色数据?.[name]),
    );
    if (!started || !joined || !debutCompleted || !debutCharactersPresent ||
        !isDebutShellRecoveryApplied(verifyStat.角色数据, shellRecovery)) {
      throw new Error('事件启动与配套人物登场事务回读不一致，禁止提前显示参与通知');
    }
    if (isDebugEnabled()) {
      debugGroupCollapsed('🔍 批量开始后的事件系统状态');
      console.log(JSON.parse(JSON.stringify(verifyStat.事件系统 || {})));
      debugGroupEnd();
    }
    log('✅ 批量开始事件事务完成');
    // 参与快照已在开始事务中提交；结局状态是可派生展示字段，
    // 不允许其写入失败反向否定已确认的事件开始主事务。
    if (joiningNames.length > 0) {
      try {
        await syncParticipationOutcomeStates(eventDefinitions, verifyVars);
      } catch (error) {
        logWarning('事件已参与，但结局状态派生同步失败，将由下轮检查补全:', error);
      }
    }
    logSuccess(`批量开始了 ${eventNames.length} 个事件:`, eventNames);

    assertCurrentTask();
    // 显示通知（限制数量避免刷屏）
    if (eventNames.length <= 5) {
      eventNames.forEach(name => {
        notifyEvent({
          kind: 'event-started',
          level: 'info',
          message: `📜 事件开始: ${name}`,
          eventNames: [name],
          durationMs: 2000,
        });
      });
    } else {
      notifyEvent({
        kind: 'event-started',
        level: 'info',
        message: `📜 ${eventNames.length} 个事件已开始`,
        eventNames,
        durationMs: 3000,
      });
    }
    // 开始与参与都是已确认状态，两个通知此时都不能抢跑。
    await notifyPlayerEnteredEvents(joiningNames, assertCurrentTask);
    return true;
  } catch (error) {
    logError(`批量开始事件失败`, error);
    return false;
  } finally {
    debugGroupEnd();
  }
}

export async function batchExpireEvents(eventNames, eventDefinitions) {
  const uniqueEventNames = [...new Set(eventNames)].filter(eventName => eventDefinitions[eventName]);
  if (uniqueEventNames.length === 0) return true;

  const expiredPatch = Object.fromEntries(
    uniqueEventNames.map(eventName => [eventName, cloneJson(getEndTime(eventDefinitions[eventName])) || 1]),
  );
  const unstartedDeletes = Object.fromEntries(uniqueEventNames.map(eventName => [eventName, {}]));
  const committed = await writeEraTransaction(
    [
      { type: 'insert', payload: { 事件系统: { 已失效事件: expiredPatch } } },
      { type: 'delete', payload: { 事件系统: { 未发生事件: unstartedDeletes } } },
    ],
    `batch-expire-${uniqueEventNames.length}`,
    { verifyFinal: true },
  );
  if (committed) logSuccess(`已将 ${uniqueEventNames.length} 个条件事件归档为失效:`, uniqueEventNames);
  return committed;
}

// ==================== 批量完成登场事件（从未发生直接到已完成）====================
export async function batchCompleteDebutEvents(eventNames, eventDefinitions) {
  if (eventNames.length === 0) return true;
  const assertCurrentTask = captureTaskGuard();

  debugGroup(`🎭 批量完成登场事件 (${eventNames.length}个)`);

  try {
    const beforeDebut = (await getVariables({ type: 'chat' }))?.stat_data || {};
    // 收集所有需要应用的 insert 差分
    const 登场事件差分 = {
      insert: {},
    };

    const 已完成事件对象 = {};
    const 未发生删除对象 = {};

    for (const eventName of eventNames) {
      const eventData = eventDefinitions[eventName];
      if (!eventData) {
        logWarning(`事件定义未找到: ${eventName}`);
        continue;
      }

      // 登场事件只处理 insert 操作（添加人物变量）
      const delta = eventData.insert || {};
      for (const charName in delta) {
        if (!登场事件差分.insert[charName]) {
          登场事件差分.insert[charName] = {};
        }
        mergeCharacterDeltaForEvent(
          登场事件差分.insert[charName],
          delta[charName],
          eventName,
          beforeDebut?.世界信息?.时间,
        );
        log(`[登场事件 INSERT] 准备新增角色: ${charName}`);
      }

      // 标记为已完成（0表示玩家未参与）
      已完成事件对象[eventName] = 0;
      未发生删除对象[eventName] = {};
    }

    // 1. 应用 insert 差分（添加人物变量）
    if (Object.keys(登场事件差分.insert).length > 0) {
      debugGroup('🔄 应用登场事件人物差分');
      if (isDebugEnabled()) {
        log(`[INSERT] 合并后的差分:`, JSON.parse(JSON.stringify(登场事件差分.insert)));
      }
      const insertPayload = { 角色数据: 登场事件差分.insert };

      log(`🚀 [INSERT] 发送 era:insertByObject 指令`);
      log(`✅ [INSERT] 已加入登场事件事务`);
      debugGroupEnd();
    }

    // 2. 批量将事件移至"已完成"
    const completedPayload = {
      事件系统: {
        已完成事件: 已完成事件对象,
      },
    };
    // 3. 批量从"未发生"中删除
    const deletePayload = {
      事件系统: {
        未发生事件: 未发生删除对象,
      },
    };
    // ERA Insert 不覆盖 $template 提前生成的空字符串/零属性。
    // 仅对识别出的模板空壳使用已有的 update 机制补齐默认叶子；不触碰非默认值、位置或经历。
    const shellRecovery = buildDebutShellRecoveryPatch(beforeDebut.角色数据, 登场事件差分.insert);
    const debutOperations = [];
    if (Object.keys(登场事件差分.insert).length > 0) {
      debutOperations.push({ type: 'insert', payload: { 角色数据: 登场事件差分.insert } });
    }
    if (Object.keys(shellRecovery).length > 0) {
      debutOperations.push({ type: 'update', payload: { 角色数据: shellRecovery } });
      logWarning('正式登场检测到 ERA 模板空壳，追加精确叶子补全:', Object.keys(shellRecovery));
    }
    debutOperations.push({ type: 'insert', payload: completedPayload }, { type: 'delete', payload: deletePayload });
    log('🚀 在同一 ERA 事务中应用登场差分、完成状态与未发生清理');
    const committed = await writeEraTransaction(debutOperations, `batch-complete-debut-${eventNames.length}`);
    if (!committed) throw new Error('人物登场事件事务未确认提交');

    // 只读确认与人物数据属于同一事务；不对失败写入做补偿或重试。
    const verifyVars = await getVariables({ type: 'chat' });
    const verifyStat = verifyVars?.stat_data || {};
    const completed = eventNames.every(name =>
      Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.已完成事件 || {}, name) &&
      !Object.prototype.hasOwnProperty.call(verifyStat.事件系统?.未发生事件 || {}, name),
    );
    if (!completed || !isDebutShellRecoveryApplied(verifyStat.角色数据, shellRecovery)) {
      throw new Error('登场事件事务回读未通过（事件终态或模板空壳补全不一致），禁止成功通知');
    }
    log('✅ 登场事件事务完成');
    if (isDebugEnabled()) {
      debugGroupCollapsed('🔍 登场事件完成后的事件系统状态');
      console.log(JSON.parse(JSON.stringify(verifyVars?.stat_data?.事件系统 || {})));
      debugGroupEnd();
    }

    logSuccess(`批量完成了 ${eventNames.length} 个登场事件:`, eventNames);

    assertCurrentTask();
    // 显示通知
    if (eventNames.length <= 5) {
      eventNames.forEach(name => {
        notifyEvent({
          kind: 'debut-event-completed',
          level: 'success',
          message: `🎭 登场事件完成: ${name}`,
          eventNames: [name],
          durationMs: 2000,
        });
      });
    } else {
      notifyEvent({
        kind: 'debut-event-completed',
        level: 'success',
        message: `🎭 ${eventNames.length} 个登场事件已完成`,
        eventNames,
        durationMs: 3000,
      });
    }
    return true;
  } catch (error) {
    logError(`批量完成登场事件失败`, error);
    // 保留原始失败原因，供严格回合结算握手和界面提示定位。
    // 事务本身仍禁止在结果未知时自动重试。
    throw error;
  } finally {
    debugGroupEnd();
  }
}

function buildPlayerParticipationDescription(eventName, eventData, actualEndTime) {
  const { startTime, endTime } = resolveActualEventWindow(eventData, actualEndTime);
  const timeRange = startTime && endTime ? `${formatDate(startTime)} 到 ${formatDate(endTime)}，` : '';
  return `${timeRange}${eventData.事件详情}`;
}

export function buildPlayerParticipationEntry(eventName, eventData, currentTime, actualEndTime) {
  const branchMarkers = normalizeBranchMarkers(eventData?.分支标记);
  const rewards = parseCanonicalEventKey(eventName)?.kind === EVENT_KIND.ENCOUNTER
    ? normalizePlayerRewards(eventData, encounterSkillSet(getEventMetadata(eventData)?.skillNames))
    : undefined;
  return {
    ...(rewards ? { 玩家奖励: rewards } : {}),
    描述: buildPlayerParticipationDescription(eventName, eventData, actualEndTime),
    结局: getEventSummary(eventData),
    ...(typeof eventData?.事件地点 === 'string' && eventData.事件地点.trim()
      ? { 地点: eventData.事件地点.trim() }
      : {}),
    insert: getInitialParticipationActionDiff(eventData, 'insert', eventName),
    update: getInitialParticipationActionDiff(eventData, 'update', eventName),
    delete: getInitialParticipationActionDiff(eventData, 'delete', eventName),
    ...(Object.keys(branchMarkers).length > 0 ? { 分支标记: cloneJson(branchMarkers) } : {}),
  };
}

export async function cleanupInvalidParticipationEntries(reason = 'manual', options = {}) {
  const currentVars = await getVariables({ type: 'chat' });
  const deletePatch = buildInvalidParticipationDeletePatch(currentVars?.stat_data?.参与事件);
  if (Object.keys(deletePatch).length === 0) {
    return 0;
  }

  const committed = await writeEraTransaction(
    [{ type: 'delete', payload: { 参与事件: deletePatch } }],
    `delete-invalid-participation-${reason}`,
  );
  if (!committed) {
    logWarning('非法参与事件清理事务未能确认提交，保留原条目等待后续稳定检查:', Object.keys(deletePatch));
    if (options.requireConfirmedSettlement) throw new Error('非法参与事件清理未确认');
    return 0;
  }
  const verified = (await getVariables({ type: 'chat' }))?.stat_data?.参与事件 || {};
  if (Object.keys(deletePatch).some(key => Object.prototype.hasOwnProperty.call(verified, key))) {
    if (options.requireConfirmedSettlement) throw new Error('非法参与事件清理回读不一致');
    return 0;
  }
  logWarning(`已清理 ${Object.keys(deletePatch).length} 个非法参与事件条目:`, Object.keys(deletePatch));
  return Object.keys(deletePatch).length;
}

export async function playerJoinsEvents(eventNames, eventDefinitions, options = {}) {
  const assertCurrentTask = captureTaskGuard();
  const uniqueEventNames = [...new Set(eventNames)].filter(eventName => eventDefinitions[eventName]);
  if (uniqueEventNames.length === 0) {
    return [];
  }

  debugGroup(`👤 玩家参与事件 (${uniqueEventNames.length}个)`);

  try {
    const currentVars = await getVariables({ type: 'chat' });
    const currentParticipation = currentVars?.stat_data?.参与事件;
    const currentTime = currentVars?.stat_data?.世界信息?.时间 || {};
    const inProgressEvents = currentVars?.stat_data?.事件系统?.进行中事件 || {};
    const eventsToJoin = uniqueEventNames.filter(eventName => !hasParticipationEntry(currentParticipation, eventName));

    if (eventsToJoin.length === 0) {
      debugGroupEnd();
      return [];
    }

    const participationPatch = Object.fromEntries(
      eventsToJoin.map(eventName => {
        const eventData = eventDefinitions[eventName];
        return [
          eventName,
          buildPlayerParticipationEntry(eventName, eventData, currentTime, inProgressEvents[eventName]),
        ];
      }),
    );

    const committed = await writeEraTransaction(
      [{ type: 'insert', payload: { 参与事件: participationPatch } }],
      `player-joins-events-${eventsToJoin.length}`,
    );
    if (!committed) throw new Error('玩家参与事件事务未确认提交');
    const verified = await getVariables({ type: 'chat' });
    const verifiedNames = eventsToJoin.filter(name =>
      hasParticipationEntry(verified?.stat_data?.参与事件, name),
    );
    if (verifiedNames.length !== eventsToJoin.length) {
      throw new Error('玩家参与事件回读未确认全部参与记录');
    }
    try {
      await syncParticipationOutcomeStates(eventDefinitions, verified);
    } catch (error) {
      logWarning('玩家参与已确认，但结局状态派生同步失败，将由后续检查补全:', error);
    }
    assertCurrentTask();
    await notifyPlayerEnteredEvents(verifiedNames, assertCurrentTask);
    logSuccess(`玩家已参与 ${verifiedNames.length} 个事件:`, verifiedNames);

    debugGroupEnd();
    return verifiedNames;
  } catch (error) {
    logError('玩家参与事件失败', error);
    debugGroupEnd();
    if (options.requireConfirmedSettlement) throw error;
    return [];
  }
}

// ==================== 玩家参与事件 (时间平移 + 规范运行时键) ====================
export async function playerJoinsEvent(eventName, eventData) {
  const joinedEvents = await playerJoinsEvents([eventName], { [eventName]: eventData });
  return joinedEvents.length > 0;
}

function buildSettlementBranchSnapshot(eventName, eventData, statData) {
  const participationEntry = getParticipationEntry(statData?.参与事件, eventName);
  if (participationEntry) {
    // Old participated saves did not carry branch markers. Their result must
    // remain unknown instead of guessing the current worldbook default.
    return normalizeBranchMarkers(participationEntry.分支标记);
  }
  return normalizeBranchMarkers(eventData?.分支标记);
}

/** 有分支标记时保留结算预备快照；普通事件无标记则跳过额外 ERA 事务。 */
async function prepareSettlementBranchSnapshots(eventNames, definitions, statData) {
  const existing = statData?.前端变量?.事件结算进度 || {};
  const patch = {};
  for (const eventName of eventNames) {
    if (isPlainObject(existing[eventName]?.分支标记) &&
        Object.keys(existing[eventName].分支标记).length > 0) continue;
    const markers = buildSettlementBranchSnapshot(eventName, definitions[eventName], statData);
    if (Object.keys(markers).length > 0) patch[eventName] = { 分支标记: markers };
  }
  if (Object.keys(patch).length === 0) return statData;
  const committed = await writeEraTransaction(
    [{ type: 'insert', payload: { 前端变量: { 事件结算进度: patch } } }],
    `prepare-event-settlement-${Object.keys(patch).length}`,
  );
  if (!committed) throw new Error('事件结算分支快照未确认提交');
  const fresh = (await getVariables({ type: 'chat' }))?.stat_data || {};
  for (const [eventName, frozen] of Object.entries(patch)) {
    if (JSON.stringify(fresh.前端变量?.事件结算进度?.[eventName]?.分支标记) !==
        JSON.stringify(frozen.分支标记)) throw new Error('分支快照回读不一致');
  }
  return fresh;
}

// ==================== 批量结束事件并应用差分 ====================
export async function batchEndEvents(eventNames, eventDefinitions, options = {}) {
  if (eventNames.length === 0) return true;
  const assertCurrentTask = captureTaskGuard();

  debugGroup(`⏹️ 批量结算事件 (${eventNames.length}个)`);

  try {
    await syncParticipationOutcomeStates(eventDefinitions, undefined, { requireConfirmedSettlement: true });
    const currentVars = await getVariables({ type: 'chat' });
    const statData = await prepareSettlementBranchSnapshots(eventNames, eventDefinitions, currentVars.stat_data);
    const 参与事件 = statData.参与事件 || {};
    const rewardsByEvent = new Map();

    const 合并后的差分 = {
      insert: {},
      update: {},
      delete: {},
    };
    const 已完成事件对象 = {};
    const 进行中删除对象 = {};
    const 未发生删除对象 = {};
    const 参与删除对象 = {};
    const participationByEvent = {};
    const branchResults = {};

    for (const eventName of eventNames) {
      const eventData = eventDefinitions[eventName];
      if (!eventData) {
        logWarning(`事件定义未找到: ${eventName}`);
        continue;
      }

      const completedParticipationFlag = statData?.事件系统?.已完成事件?.[eventName] === 1;
      const playerParticipated = hasParticipationEntry(参与事件, eventName) || completedParticipationFlag;
      participationByEvent[eventName] = playerParticipated;
      log(`事件 ${eventName}: 玩家是否参与? ${playerParticipated}`);

      const participationEntry = hasParticipationEntry(参与事件, eventName)
        ? getParticipationEntry(参与事件, eventName)
        : null;
      if (participationEntry && parseCanonicalEventKey(eventName)?.kind === EVENT_KIND.ENCOUNTER &&
          !Object.hasOwn(statData.事件系统?.已完成事件 || {}, eventName)) {
        const rewards = normalizePlayerRewards(participationEntry, encounterSkillSet(getEventMetadata(eventData)?.skillNames));
        if (rewards && Object.keys(rewards).length) rewardsByEvent.set(eventName, rewards);
      }
      const biographyDateTime = resolveEventSettlementGameTime(eventName, eventData, statData);
      const frozenMarkers = isPlainObject(statData?.前端变量?.事件结算进度?.[eventName]?.分支标记)
        ? normalizeBranchMarkers(statData.前端变量.事件结算进度[eventName].分支标记)
        : buildSettlementBranchSnapshot(eventName, eventData, statData);
      if (Object.keys(frozenMarkers).length > 0) branchResults[eventName] = cloneJson(frozenMarkers);

      for (const actionKey of EVENT_DIFF_ACTIONS) {
        if (playerParticipated) {
          const participationDelta = getParticipationActionDiff(participationEntry, actionKey);
          if (Object.keys(participationDelta).length > 0) {
            mergeEventActionDelta(
              合并后的差分,
              actionKey,
              participationDelta,
              eventName,
              statData,
              biographyDateTime,
              `参与事件.${actionKey}`,
            );
          }
        } else {
          mergeEventActionDelta(合并后的差分, actionKey, eventData[actionKey] || {}, eventName, statData, biographyDateTime, actionKey);
        }
      }

      已完成事件对象[eventName] = playerParticipated ? 1 : 0;
      进行中删除对象[eventName] = {};
      if (options.deleteUnstarted) {
        未发生删除对象[eventName] = {};
      }
      if (playerParticipated) {
        Object.assign(参与删除对象, buildParticipationDeletePatch(参与事件, eventName));
      }
    }

    const finalFollowups = buildFollowupPayloads(eventNames, eventDefinitions, statData);
    const followupPayload = Object.fromEntries(
      Object.entries(finalFollowups.followupPayload).filter(
        ([key]) => !Object.prototype.hasOwnProperty.call(statData.后续事件线索 || {}, key),
      ),
    );
    const followupCountPayload = Object.fromEntries(
      Object.entries(finalFollowups.followupCountPayload).filter(
        ([key]) => !Object.prototype.hasOwnProperty.call(statData.后续事件线索计数 || {}, key),
      ),
    );
    const frontendClueArchivePayload = Object.fromEntries(
      Object.entries(finalFollowups.frontendClueArchivePayload).filter(
        ([key]) => !Object.prototype.hasOwnProperty.call(statData.前端变量?.事件线索档案 || {}, key),
      ),
    );
    const worldEventPatch = buildWorldEventArchivePatch(eventNames, eventDefinitions, statData);
    const malformedWorldEventDeletes = Object.fromEntries(
      eventNames
        .filter(
          eventName =>
            Object.prototype.hasOwnProperty.call(statData.世界事件 || {}, eventName) &&
            !isWorldEventRecord(statData.世界事件[eventName]),
        )
        .map(eventName => [eventName, {}]),
    );

    const settlementProgressDeletes = Object.fromEntries(
      eventNames.filter(name => isPlainObject(statData.前端变量?.事件结算进度?.[name]))
        .map(name => [name, {}]),
    );
    const settlementOperations = buildPlayerRewardOperations(statData.user数据, [...rewardsByEvent.values()]);
    for (const actionKey of EVENT_DIFF_ACTIONS) {
      if (Object.keys(合并后的差分[actionKey]).length > 0) {
        settlementOperations.push({
          type: actionKey,
          payload: { 角色数据: 合并后的差分[actionKey] },
        });
      }
    }
    if (Object.keys(malformedWorldEventDeletes).length > 0) {
      settlementOperations.push({
        type: 'delete',
        payload: { 世界事件: malformedWorldEventDeletes },
      });
    }
    if (Object.keys(worldEventPatch).length > 0) {
      settlementOperations.push({
        type: 'insert',
        payload: { 世界事件: worldEventPatch },
      });
    }
    if (Object.keys(branchResults).length > 0) {
      settlementOperations.push({
        type: 'insert',
        payload: { 事件分支结果: branchResults },
      });
    }
    settlementOperations.push(
      { type: 'insert', payload: { 事件系统: { 已完成事件: 已完成事件对象 } } },
      { type: 'delete', payload: { 事件系统: { 进行中事件: 进行中删除对象 } } },
    );
    if (Object.keys(未发生删除对象).length > 0) {
      settlementOperations.push({
        type: 'delete',
        payload: { 事件系统: { 未发生事件: 未发生删除对象 } },
      });
    }
    if (Object.keys(参与删除对象).length > 0) {
      settlementOperations.push({ type: 'delete', payload: { 参与事件: 参与删除对象 } });
    }
    if (Object.keys(followupPayload).length > 0 || Object.keys(followupCountPayload).length > 0) {
      settlementOperations.push({
        type: 'insert',
        payload: {
          后续事件线索: followupPayload,
          后续事件线索计数: followupCountPayload,
        },
      });
    }
    if (Object.keys(frontendClueArchivePayload).length > 0) {
      settlementOperations.push({
        type: 'insert',
        payload: {
          前端变量: {
            事件线索档案: frontendClueArchivePayload,
          },
        },
      });
    }

    if (Object.keys(settlementProgressDeletes).length > 0) {
      settlementOperations.push({
        type: 'delete', payload: { 前端变量: { 事件结算进度: settlementProgressDeletes } },
      });
    }
    const committed = await writeEraTransaction(settlementOperations, `batch-end-events-${eventNames.length}`, {
      verifyFinal: true,
    });
    if (!committed) {
      throw new Error('事件结算 ERA 事务未能确认提交');
    }

    const finalVerifyVars = await getVariables({ type: 'chat' });
    const finalVerifyStat = finalVerifyVars?.stat_data || {};
    const finalCompletionPersisted = eventNames.every(eventName => {
      const eventData = eventDefinitions[eventName];
      const archiveReady =
        !isOrdinaryWorldEvent(eventData) || isWorldEventRecord(finalVerifyStat.世界事件?.[eventName]);
      return (
        Object.prototype.hasOwnProperty.call(finalVerifyStat.事件系统?.已完成事件 || {}, eventName) &&
        !Object.prototype.hasOwnProperty.call(finalVerifyStat.事件系统?.进行中事件 || {}, eventName) &&
        (!options.deleteUnstarted ||
          !Object.prototype.hasOwnProperty.call(finalVerifyStat.事件系统?.未发生事件 || {}, eventName)) &&
        !hasParticipationEntry(finalVerifyStat.参与事件, eventName) &&
        !Object.prototype.hasOwnProperty.call(finalVerifyStat.前端变量?.事件结算进度 || {}, eventName) &&
        archiveReady &&
        (!branchResults[eventName] ||
          JSON.stringify(finalVerifyStat.事件分支结果?.[eventName]) === JSON.stringify(branchResults[eventName]))
      );
    });
    const finalFollowupsPersisted = Object.keys(followupPayload).every(
      key =>
        finalVerifyStat.后续事件线索?.[key] === followupPayload[key] &&
        finalVerifyStat.后续事件线索计数?.[key] === followupCountPayload[key],
    );
    const finalFrontendCluesPersisted = Object.keys(frontendClueArchivePayload).every(
      key =>
        JSON.stringify(finalVerifyStat.前端变量?.事件线索档案?.[key]) ===
        JSON.stringify(frontendClueArchivePayload[key]),
    );
    if (!finalCompletionPersisted || !finalFollowupsPersisted || !finalFrontendCluesPersisted) {
      throw new Error('事件完成终态单次提交后校验失败');
    }

    logSuccess(`批量结算完成 ${eventNames.length} 个事件（单次 ERA 事务）:`, eventNames);
    if (!options.silent) {
      assertCurrentTask();
      if (eventNames.length <= 5) {
        eventNames.forEach(name =>
          notifyEvent({
            kind: 'event-completed',
            level: 'success',
            message: `✅ 事件完成: ${name}`,
            eventNames: [name],
            durationMs: 2000,
          }),
        );
      } else {
        notifyEvent({
          kind: 'event-completed',
          level: 'success',
          message: `✅ ${eventNames.length} 个事件已完成`,
          eventNames,
          durationMs: 3000,
        });
      }
    }
    return true;
  } catch (error) {
    logError(`批量结算事件失败`, error);
    return false;
  } finally {
    debugGroupEnd();
  }
}

// ==================== 后续事件线索 ====================
export function buildFollowupPayloads(eventNames, eventDefinitions, statData = {}) {
  const followupPayload = {};
  const followupCountPayload = {};
  const frontendClueArchivePayload = {};
  const currentTime = statData?.世界信息?.时间;
  const activeEvents = statData?.事件系统?.进行中事件 || {};
  const completedEvents = statData?.事件系统?.已完成事件 || {};
  const expiredEvents = statData?.事件系统?.已失效事件 || {};

  for (const eventName of eventNames) {
    const eventData = eventDefinitions[eventName];
    for (const [targetReference, description] of Object.entries(normalizeFollowupEvents(eventData?.后续事件))) {
      const targetEventKey = resolveEventReference(eventName, targetReference, eventDefinitions);
      const targetEventData = eventDefinitions[targetEventKey];
      if (!targetEventData || Object.prototype.hasOwnProperty.call(followupPayload, targetEventKey)) continue;

      // 历史追赶结算时，不再把已经到期/结束的中间节点重新塞回事件卷轴。
      // 只为仍处于未来的后续事件保留线索；已进入进行中/完成/失效终态的目标也不再重复建档。
      if (
        Object.prototype.hasOwnProperty.call(activeEvents, targetEventKey) ||
        Object.prototype.hasOwnProperty.call(completedEvents, targetEventKey) ||
        Object.prototype.hasOwnProperty.call(expiredEvents, targetEventKey)
      ) {
        continue;
      }

      const plannedStart = getSingleConditionTimeAnchor(targetEventData.触发条件);
      const runtimeStart = statData?.事件系统?.未发生事件?.[targetEventKey];
      const runtimeAnchor = isPlainObject(runtimeStart) ? getSingleConditionTimeAnchor(runtimeStart) : null;
      const hasRuntimeStart =
        runtimeAnchor &&
        JSON.stringify(runtimeStart) !== JSON.stringify(plannedStart);
      const { startTime, endTime } = hasRuntimeStart
        ? buildActualEventWindow(targetEventData, runtimeAnchor, true)
        : buildActualEventWindow(targetEventData, null, false);

      if (currentTime && startTime && compareTime(currentTime, startTime, '>=')) {
        log(`跳过已过时的后续线索: ${eventName} -> ${targetEventKey}`);
        continue;
      }

      const location = targetEventData.事件地点;
      const contextParts = [
        startTime ? `开始：${formatDate(startTime)}` : '',
        endTime ? `结束：${formatDate(endTime)}` : '',
        location ? `地点：${location}` : '',
        `可能会发生的事件脉络：${description}`,
      ].filter(Boolean);
      followupPayload[targetEventKey] = contextParts.join('｜');
      followupCountPayload[targetEventKey] = CONFIG.DEFAULT_FOLLOWUP_LIFETIME;
      frontendClueArchivePayload[targetEventKey] = {
        来源事件: eventName,
        线索: String(description || '').trim(),
        ...(startTime ? { 开始时间: cloneJson(startTime) } : {}),
        ...(endTime ? { 结束时间: cloneJson(endTime) } : {}),
        ...(location ? { 地点: location } : {}),
        ...(currentTime ? { 获得时间: cloneJson(currentTime) } : {}),
      };
      log(`为事件 ${eventName} 生成后续线索: ${targetEventKey}`);
    }
  }

  return { followupPayload, followupCountPayload, frontendClueArchivePayload };
}

export async function cleanupFrontendEventClueArchiveByState(reason = 'manual', options = {}) {
  debugGroup(`🗂️ 清理已进入终态的前端事件线索: ${reason}`);

  const currentVars = await getVariables({ type: 'chat' });
  const statData = currentVars?.stat_data || {};
  const archive = statData?.前端变量?.事件线索档案 || {};
  if (!isPlainObject(archive) || Object.keys(archive).length === 0) {
    debugGroupEnd();
    return 0;
  }

  const active = statData?.事件系统?.进行中事件 || {};
  const completed = statData?.事件系统?.已完成事件 || {};
  const expired = statData?.事件系统?.已失效事件 || {};
  const keysToDelete = Object.keys(archive).filter(
    key =>
      Object.prototype.hasOwnProperty.call(active, key) ||
      Object.prototype.hasOwnProperty.call(completed, key) ||
      Object.prototype.hasOwnProperty.call(expired, key),
  );

  if (keysToDelete.length === 0) {
    debugGroupEnd();
    return 0;
  }

  const committed = await writeEraTransaction(
    [
      {
        type: 'delete',
        payload: {
          前端变量: {
            事件线索档案: Object.fromEntries(keysToDelete.map(key => [key, {}])),
          },
        },
      },
    ],
    `cleanup-frontend-event-clues-${reason}`,
  );
  if (!committed) {
    debugGroupEnd();
    if (options.requireConfirmedSettlement) throw new Error('前端事件线索清理未确认');
    return 0;
  }
  const verifiedArchive = (await getVariables({ type: 'chat' }))?.stat_data?.前端变量?.事件线索档案 || {};
  if (keysToDelete.some(key => Object.prototype.hasOwnProperty.call(verifiedArchive, key))) {
    debugGroupEnd();
    if (options.requireConfirmedSettlement) throw new Error('前端事件线索清理回读不一致');
    return 0;
  }
  logSuccess(`✅ 已清理 ${keysToDelete.length} 条失去未来线索意义的前端事件线索`);
  debugGroupEnd();
  return keysToDelete.length;
}

export async function cleanupFollowupCluesForActiveParticipation(eventDefinitions, reason = 'manual', options = {}) {
  debugGroup(`🧹 清理已参与后续事件线索: ${reason}`);

  const currentVars = await getVariables({ type: 'chat' });
  const participation = currentVars?.stat_data?.参与事件 || {};
  const followupClues = currentVars?.stat_data?.后续事件线索 || {};
  const followupCounters = currentVars?.stat_data?.后续事件线索计数 || {};
  const participationKeys = new Set(Object.keys(participation));
  const keysToDelete = new Set();
  const followupIndex = getFollowupReferenceIndex(eventDefinitions);

  if (
    participationKeys.size === 0 ||
    (Object.keys(followupClues).length === 0 && Object.keys(followupCounters).length === 0)
  ) {
    debugGroupEnd();
    return 0;
  }

  for (const participationKey of participationKeys) {
    const clueSets = [followupIndex.clueKeysByTargetKey.get(participationKey)];

    for (const clueSet of clueSets) {
      if (!clueSet) continue;

      for (const clueKey of clueSet) {
        if (clueKey in followupClues || clueKey in followupCounters) {
          keysToDelete.add(clueKey);
        }
      }
    }
  }

  if (keysToDelete.size === 0) {
    debugGroupEnd();
    return 0;
  }

  const deletePayload = {
    后续事件线索: Object.fromEntries([...keysToDelete].map(key => [key, {}])),
    后续事件线索计数: Object.fromEntries([...keysToDelete].map(key => [key, {}])),
  };

  log('🚀 发送 era:deleteByObject 指令 (清理已参与后续事件线索):', deletePayload);
  const committed = await writeEraTransaction([{ type: 'delete', payload: deletePayload }], `delete-active-followups-${reason}`);
  if (!committed) {
    debugGroupEnd();
    if (options.requireConfirmedSettlement) throw new Error('已参与后续事件线索清理未确认');
    return 0;
  }
  const verifiedStat = (await getVariables({ type: 'chat' }))?.stat_data || {};
  if ([...keysToDelete].some(key =>
    Object.prototype.hasOwnProperty.call(verifiedStat.后续事件线索 || {}, key) ||
    Object.prototype.hasOwnProperty.call(verifiedStat.后续事件线索计数 || {}, key))) {
    debugGroupEnd();
    if (options.requireConfirmedSettlement) throw new Error('已参与后续事件线索清理回读不一致');
    return 0;
  }
  logSuccess(`✅ 已清理 ${keysToDelete.size} 个已参与后续事件线索`);

  debugGroupEnd();
  return keysToDelete.size;
}
