// Manifest-backed candidate selection for the sparse future-event state.

import { getSingleConditionTimeAnchor } from './era-event-schema.js';
import { calculateTimeOffset, timeToTotalMinutes } from './era-utils.js';
import { getLocationRegionPath } from '../shared/locationPath.js';
import { EVENT_KIND, parseCanonicalEventKey } from '../shared/eventKey.js';
import { getManifestIndex } from './era-manifest-index.js';

// 有时间锚点的剧情继续按原窗口排程。无锚点奇遇保留原条件，下轮重新判断。
export function deferredEncountersAtScope(names, definitions) {
  const encounters = names.filter(name =>
    parseCanonicalEventKey(name)?.kind === EVENT_KIND.ENCOUNTER &&
    !getSingleConditionTimeAnchor(definitions[name]?.触发条件),
  );
  if (encounters.length < names.length) return new Set(encounters);
  const needsSkill = condition => Boolean(
    /^user数据\.(?:功法|武功)\./u.test(condition?.变量) ||
    ['全部', '任一'].some(key => Array.isArray(condition?.[key]) && condition[key].some(needsSkill)),
  );
  // 先处理入门机会，再处理依赖已学功法的进阶机会。其余按 runtimeKey 稳定排序。
  encounters.sort();
  encounters.sort((a, b) =>
    Number(needsSkill(definitions[a]?.触发条件)) - Number(needsSkill(definitions[b]?.触发条件)),
  );
  return new Set(encounters.slice(1));
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function eventTimeToHours(time) {
  if (!time || typeof time !== 'object') return null;
  return timeToTotalMinutes(time) / 60;
}

function upperBound(entries, hour) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (Number(entries[middle]?.hour) <= hour) low = middle + 1;
    else high = middle;
  }
  return low;
}

function addThroughHour(target, entries, hour) {
  for (const entry of entries.slice(0, upperBound(entries, hour))) {
    if (entry?.runtimeKey) target.add(entry.runtimeKey);
  }
}

export function getManifestEventCandidateKeys(manifest, currentTime, statData) {
  if (!isPlainObject(manifest)) return null;
  const currentHour = eventTimeToHours(currentTime);
  if (currentHour === null) return [];

  const indexes = manifest.indexes || {};
  const candidates = new Set();
  addThroughHour(candidates, Array.isArray(indexes.byTrigger) ? indexes.byTrigger : [], currentHour);
  addThroughHour(candidates, Array.isArray(indexes.byDiscovery) ? indexes.byDiscovery : [], currentHour);
  const { entryByKey, conditionalKeys } = getManifestIndex(manifest);
  conditionalKeys.forEach(key => candidates.add(key));

  const completed = statData?.事件系统?.已完成事件 || {};
  const expired = statData?.事件系统?.已失效事件 || {};
  const active = statData?.事件系统?.进行中事件 || {};
  const unstarted = statData?.事件系统?.未发生事件 || {};
  for (const key of Object.keys(active)) candidates.add(key);
  // 稀疏未来状态通常不保存完整未发生列表，但相对时间平移后的少量事件会把
  // 新触发条件写回这个现有桶。它们必须在脚本重载后继续参与候选检查。
  for (const [key, condition] of Object.entries(unstarted)) {
    const entry = entryByKey.get(key);
    const plannedCondition = entry?.triggerCondition || entry?.triggerTime;
    if (!plannedCondition || JSON.stringify(condition) !== JSON.stringify(plannedCondition)) {
      candidates.add(key);
    }
  }

  return [...candidates].filter(key => {
    if (Object.prototype.hasOwnProperty.call(completed, key)) return false;
    if (Object.prototype.hasOwnProperty.call(expired, key)) return false;
    if (Object.prototype.hasOwnProperty.call(active, key)) return true;
    if (Object.prototype.hasOwnProperty.call(unstarted, key)) return true;
    const entry = entryByKey.get(key);
    if (entry?.conditional) return true;
    // Discovery index also contains already-scheduled events; only retain
    // future events inside their ten-day discovery window.
    return Number.isFinite(entry?.discoveryHour) && Number(entry.discoveryHour) <= currentHour;
  });
}

function cloneJson(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function replaceSingleTimeAnchor(condition, nextTime) {
  if (!isPlainObject(condition)) return condition;

  const directAnchor = getSingleConditionTimeAnchor(condition);
  if (!directAnchor) return cloneJson(condition);

  if (
    (condition.类型 === undefined || condition.类型 === '时间') &&
    ['年', '月', '日'].every(key => Object.prototype.hasOwnProperty.call(condition, key))
  ) {
    return {
      ...cloneJson(condition),
      ...cloneJson(nextTime),
    };
  }

  if (isPlainObject(condition.时间)) {
    return {
      ...cloneJson(condition),
      时间: cloneJson(nextTime),
    };
  }

  for (const key of ['全部', '任一']) {
    if (!Array.isArray(condition[key])) continue;
    let replaced = false;
    const children = condition[key].map(child => {
      if (replaced || !getSingleConditionTimeAnchor(child)) return cloneJson(child);
      replaced = true;
      return replaceSingleTimeAnchor(child, nextTime);
    });
    if (replaced) {
      return {
        ...cloneJson(condition),
        [key]: children,
      };
    }
  }

  return cloneJson(condition);
}

/**
 * 把同一地点同批命中的事件按原始触发时间排序。首事件锚定 currentTime，
 * 其余事件保持相对首事件的原始时间差，并继续留在未发生事件中。
 */
export function buildRelativeEventRebasePlan(eventNames, eventDefinitions, currentTime) {
  const candidates = [...new Set(eventNames)]
    .map((eventName, originalIndex) => {
      const eventData = eventDefinitions?.[eventName];
      const plannedTime = getSingleConditionTimeAnchor(eventData?.触发条件);
      return plannedTime
        ? {
            eventName,
            eventData,
            plannedTime,
            plannedMinutes: timeToTotalMinutes(plannedTime),
            originalIndex,
          }
        : null;
    })
    .filter(Boolean)
    .sort((left, right) => left.plannedMinutes - right.plannedMinutes || left.originalIndex - right.originalIndex);

  if (candidates.length === 0) {
    return { firstEventName: null, orderedEventNames: [], deferredConditions: {} };
  }

  const first = candidates[0];
  const deferredConditions = {};
  for (const candidate of candidates.slice(1)) {
    const deltaMinutes = candidate.plannedMinutes - first.plannedMinutes;
    const shiftedTime = calculateTimeOffset(currentTime, { 分: deltaMinutes });
    deferredConditions[candidate.eventName] = replaceSingleTimeAnchor(candidate.eventData.触发条件, shiftedTime);
  }

  return {
    firstEventName: first.eventName,
    orderedEventNames: candidates.map(candidate => candidate.eventName),
    deferredConditions,
  };
}

/**
 * 十天弹性窗口可能同时暴露同一区域的一整串事件。
 * 传闻层只展示每个“区域（前两级地点）”中最早的一条；当前条进入进行中/完成后，
 * 下一条才会在下一轮候选计算中浮现。这里只约束传闻/预告展示，不改事件真实触发时间。
 */
export function selectEarliestDiscoverableEventPerRegion(eventNames, eventDefinitions) {
  const winnerByRegion = new Map();
  const passthrough = new Set();

  eventNames.forEach((eventName, index) => {
    const eventData = eventDefinitions?.[eventName];
    const region = getLocationRegionPath(eventData?.事件地点);
    if (!region) {
      passthrough.add(eventName);
      return;
    }

    const triggerTime = getSingleConditionTimeAnchor(eventData?.触发条件);
    const triggerMinutes = triggerTime ? timeToTotalMinutes(triggerTime) : Number.POSITIVE_INFINITY;
    const current = winnerByRegion.get(region);
    if (
      !current ||
      triggerMinutes < current.triggerMinutes ||
      (triggerMinutes === current.triggerMinutes && index < current.index)
    ) {
      winnerByRegion.set(region, { eventName, triggerMinutes, index });
    }
  });

  const selected = new Set([...passthrough, ...[...winnerByRegion.values()].map(item => item.eventName)]);
  return eventNames.filter(eventName => selected.has(eventName));
}

export function sortUnstartedEventsByTrigger(unstartedEvents) {
  return Object.fromEntries(
    Object.entries(unstartedEvents || {})
      .map(([eventName, condition], originalIndex) => ({
        eventName,
        condition,
        triggerTime: getSingleConditionTimeAnchor(condition),
        originalIndex,
      }))
      .sort((left, right) => {
        if (!left.triggerTime && !right.triggerTime) return left.originalIndex - right.originalIndex;
        if (!left.triggerTime) return 1;
        if (!right.triggerTime) return -1;
        return (
          timeToTotalMinutes(left.triggerTime) - timeToTotalMinutes(right.triggerTime) ||
          left.originalIndex - right.originalIndex
        );
      })
      .map(({ eventName, condition }) => [eventName, condition]),
  );
}

export function buildEventScheduleState(manifestHash, currentTime) {
  return {
    schemaVersion: 1,
    manifestHash: typeof manifestHash === 'string' ? manifestHash : '',
    lastCheckedTime: currentTime && typeof currentTime === 'object' ? JSON.parse(JSON.stringify(currentTime)) : null,
  };
}
