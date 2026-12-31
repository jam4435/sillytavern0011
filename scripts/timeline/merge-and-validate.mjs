import { wuxiaCalendarTimeToTotalMinutes } from '../../src/shared/wuxiaCalendar.js';
import {
  filterEventRecords,
  findPrimaryTriggerTime,
  formatTime,
  isTimeObject,
  normalizeTimeObject,
  parseEventKeyMeta,
  validateTimeObject,
} from './store.mjs';

function deepMergeObjects(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  const out = { ...(target && typeof target === 'object' ? target : {}) };
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeObjects(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function remapObjectKeysAndStrings(value, keyMap) {
  if (typeof value === 'string') return keyMap.get(value) ?? value;
  if (Array.isArray(value)) return value.map(v => remapObjectKeysAndStrings(v, keyMap));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const nk = keyMap.get(k) ?? k;
    out[nk] = remapObjectKeysAndStrings(v, keyMap);
  }
  return out;
}

function mergeInsertPayload(sourceRecords, newKey, overrideInsert, biographies) {
  if (overrideInsert && typeof overrideInsert === 'object') return structuredClone(overrideInsert);
  let merged = {};
  for (const rec of sourceRecords) {
    const ins = rec.data?.insert;
    if (!ins || typeof ins !== 'object') continue;
    for (const [charName, patch] of Object.entries(ins)) {
      if (!patch || typeof patch !== 'object') continue;
      const charOut = merged[charName] ? structuredClone(merged[charName]) : {};
      for (const [field, val] of Object.entries(patch)) {
        if (field === '人物经历' && val && typeof val === 'object') {
          const texts = Object.values(val).map(String).filter(Boolean);
          const prev = charOut.人物经历?.[newKey] ? [charOut.人物经历[newKey]] : [];
          charOut.人物经历 = { [newKey]: [...prev, ...texts].join(' ') };
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          charOut[field] = deepMergeObjects(charOut[field], val);
        } else {
          charOut[field] = structuredClone(val);
        }
      }
      merged[charName] = charOut;
    }
  }
  if (biographies && typeof biographies === 'object') {
    for (const [charName, bioText] of Object.entries(biographies)) {
      if (typeof bioText !== 'string' || !bioText.trim()) continue;
      merged[charName] = { ...(merged[charName] || {}), 人物经历: { [newKey]: bioText.trim() } };
    }
  }
  return merged;
}

export function planMerge(records, plan) {
  const groups = Array.isArray(plan?.merges) ? plan.merges : [];
  if (groups.length === 0) throw new Error('合并方案缺少非空的 merges 数组');

  const keyMap = new Map();
  const consumedKeys = new Set();
  const writesMap = new Map();
  const deletes = new Set();
  const diffs = [];

  for (const group of groups) {
    const { sourceKeys, newKey, startTime, endTime } = group;
    if (!Array.isArray(sourceKeys) || sourceKeys.length < 2) {
      throw new Error(`合并项 ${newKey || '(未命名)'} 至少需要 2 个 sourceKeys`);
    }
    if (!newKey || !parseEventKeyMeta(newKey)) {
      throw new Error(`非法的新事件键格式: ${newKey}`);
    }
    const sourceRecords = sourceKeys.map(k => {
      if (consumedKeys.has(k)) throw new Error(`事件被重复合并: ${k}`);
      const r = records.get(k);
      if (!r) throw new Error(`找不到源事件: ${k}`);
      consumedKeys.add(k);
      return r;
    });

    const first = sourceRecords[0];
    const last = sourceRecords[sourceRecords.length - 1];
    const resolvedStart = startTime ? normalizeTimeObject(startTime, true) : findPrimaryTriggerTime(first.data?.触发条件);
    const resolvedEnd = endTime ? normalizeTimeObject(endTime, false) : last.data?.事件结束时间;
    const errS = validateTimeObject(resolvedStart);
    const errE = validateTimeObject(resolvedEnd);
    if (errS) throw new Error(`新事件 ${newKey} 开始时间非法: ${errS}`);
    if (errE) throw new Error(`新事件 ${newKey} 结束时间非法: ${errE}`);
    if (wuxiaCalendarTimeToTotalMinutes(resolvedEnd) <= wuxiaCalendarTimeToTotalMinutes(resolvedStart)) {
      throw new Error(`新事件 ${newKey} 结束时间必须晚于开始时间`);
    }

    const participants = Array.isArray(group.participants)
      ? group.participants
      : [...new Set(sourceRecords.flatMap(r => (Array.isArray(r.data?.参与人物) ? r.data.参与人物 : [])))];

    let mergedUpdate = {};
    let mergedDelete = {};
    for (const r of sourceRecords) {
      mergedUpdate = deepMergeObjects(mergedUpdate, r.data?.update);
      mergedDelete = deepMergeObjects(mergedDelete, r.data?.delete);
    }

    const sourceSet = new Set(sourceKeys);
    const rawNext = last.data?.后续事件 && typeof last.data.后续事件 === 'object' ? last.data.后续事件 : {};
    const filteredNext = Object.fromEntries(Object.entries(rawNext).filter(([k]) => !sourceSet.has(k)));

    const mergedData = {
      事件地点: group.location || first.data?.事件地点 || '',
      触发条件: { 类型: '时间', ...normalizeTimeObject(resolvedStart, false) },
      事件结束时间: normalizeTimeObject(resolvedEnd, false),
      事件引子: group.lead || first.data?.事件引子 || '',
      事件详情: group.detail || sourceRecords.map(r => r.data?.事件详情 || '').filter(Boolean).join('\n'),
      事件概要: group.summary || sourceRecords.map(r => r.data?.事件概要 || '').filter(Boolean).join(' '),
      insert: mergeInsertPayload(sourceRecords, newKey, group.insert, group.biographies),
      update: group.update ? structuredClone(group.update) : mergedUpdate,
      ...(Object.keys(group.delete || mergedDelete).length > 0 ? { delete: structuredClone(group.delete || mergedDelete) } : {}),
      后续事件: filteredNext,
      参与人物: participants,
    };

    writesMap.set(newKey, mergedData);
    for (const k of sourceKeys) {
      keyMap.set(k, newKey);
      if (k !== newKey) deletes.add(k);
    }
    diffs.push({
      newKey,
      sourceKeys,
      window: `${formatTime(resolvedStart)} ~ ${formatTime(resolvedEnd)}`,
      participantsCount: participants.length,
    });
  }

  // 重定向新写入事件及全库其余事件中的 后续事件 / 触发条件 引用
  for (const [k, data] of writesMap.entries()) {
    if (data.后续事件) data.后续事件 = remapObjectKeysAndStrings(data.后续事件, keyMap);
    if (data.触发条件) data.触发条件 = remapObjectKeysAndStrings(data.触发条件, keyMap);
    writesMap.set(k, data);
  }

  const redirectedRefs = [];
  for (const rec of records.values()) {
    if (consumedKeys.has(rec.key) || writesMap.has(rec.key)) continue;
    const before = JSON.stringify({ t: rec.data?.触发条件, n: rec.data?.后续事件 });
    const nextTrigger = rec.data?.触发条件 ? remapObjectKeysAndStrings(rec.data.触发条件, keyMap) : rec.data?.触发条件;
    const nextFollow = rec.data?.后续事件 ? remapObjectKeysAndStrings(rec.data.后续事件, keyMap) : rec.data?.后续事件;
    const after = JSON.stringify({ t: nextTrigger, n: nextFollow });
    if (before !== after) {
      const copy = structuredClone(rec.data);
      if (nextTrigger !== undefined) copy.触发条件 = nextTrigger;
      if (nextFollow !== undefined) copy.后续事件 = nextFollow;
      writesMap.set(rec.key, copy);
      redirectedRefs.push(rec.key);
    }
  }

  // 若合并使某回首事件早于该回 00-人物登场，自动将 00-人物登场前移至首事件开始时间
  const earliestByChapter = new Map();
  for (const [k, data] of writesMap.entries()) {
    const meta = parseEventKeyMeta(k);
    if (!meta || meta.isDebut) continue;
    const st = findPrimaryTriggerTime(data?.触发条件);
    if (!st) continue;
    const chapId = `${meta.book}:${meta.chapterNum}`;
    const prev = earliestByChapter.get(chapId);
    if (!prev || wuxiaCalendarTimeToTotalMinutes(st) < wuxiaCalendarTimeToTotalMinutes(prev)) {
      earliestByChapter.set(chapId, st);
    }
  }
  const syncedDebuts = [];
  for (const rec of records.values()) {
    if (!rec.meta.isDebut) continue;
    const chapId = `${rec.meta.book}:${rec.meta.chapterNum}`;
    const targetStart = earliestByChapter.get(chapId);
    if (!targetStart) continue;
    const curStart = findPrimaryTriggerTime(rec.data?.触发条件);
    if (curStart && wuxiaCalendarTimeToTotalMinutes(curStart) > wuxiaCalendarTimeToTotalMinutes(targetStart)) {
      const copy = structuredClone(rec.data);
      copy.触发条件 = { 类型: '时间', ...normalizeTimeObject(targetStart, false) };
      writesMap.set(rec.key, copy);
      syncedDebuts.push({ key: rec.key, before: formatTime(curStart), after: formatTime(targetStart) });
    }
  }

  const writes = [...writesMap.entries()].map(([key, data]) => ({ key, data }));
  return { writes, deletes: [...deletes], diffs, redirectedRefs, syncedDebuts };
}

function extractNextEventKeys(follow) {
  if (!follow || typeof follow !== 'object') return [];
  if (typeof follow.事件名 === 'string') return [follow.事件名];
  if (Array.isArray(follow)) return follow.flatMap(item => extractNextEventKeys(item));
  return Object.keys(follow);
}

export function validateTimeline(records, filter = {}) {
  const issues = [];
  const all = filterEventRecords(records, { ...filter, includeDebut: false });
  const debutsByChapter = new Map();

  for (const rec of records.values()) {
    if (rec.meta.isDebut) {
      debutsByChapter.set(`${rec.meta.book}:${rec.meta.chapterNum}`, rec);
    }
  }

  const charIntervals = new Map();
  for (const rec of all) {
    const start = findPrimaryTriggerTime(rec.data?.触发条件);
    const end = rec.data?.事件结束时间;
    const errS = validateTimeObject(start);
    const errE = end ? validateTimeObject(end) : null;
    if (errS) issues.push({ level: 'error', type: 'invalid-start', key: rec.key, detail: errS });
    if (end && errE) issues.push({ level: 'error', type: 'invalid-end', key: rec.key, detail: errE });

    const sMin = !errS ? wuxiaCalendarTimeToTotalMinutes(start) : null;
    const eMin = end && !errE ? wuxiaCalendarTimeToTotalMinutes(end) : null;
    if (sMin !== null && eMin !== null && eMin <= sMin) {
      issues.push({ level: 'error', type: 'non-positive-duration', key: rec.key, detail: `${formatTime(start)} ~ ${formatTime(end)}` });
    }

    const debut = debutsByChapter.get(`${rec.meta.book}:${rec.meta.chapterNum}`);
    if (debut && sMin !== null) {
      const dt = findPrimaryTriggerTime(debut.data?.触发条件);
      if (dt && wuxiaCalendarTimeToTotalMinutes(dt) > sMin) {
        issues.push({ level: 'error', type: 'debut-after-event', key: debut.key, detail: `${formatTime(dt)} > ${rec.key} (${formatTime(start)})` });
      }
    }

    if (rec.data?.后续事件 && typeof rec.data.后续事件 === 'object') {
      for (const nextKey of extractNextEventKeys(rec.data.后续事件)) {
        if (!nextKey || nextKey === '全书完' || nextKey === '无') continue;
        const nextRec = records.get(nextKey);
        if (!nextRec) {
          issues.push({ level: 'error', type: 'broken-next-ref', key: rec.key, detail: `后续事件不存在: ${nextKey}` });
          continue;
        }
        const nStart = findPrimaryTriggerTime(nextRec.data?.触发条件);
        if (eMin !== null && nStart && wuxiaCalendarTimeToTotalMinutes(nStart) < eMin) {
          issues.push({ level: 'warn', type: 'next-before-end', key: rec.key, detail: `结束 ${formatTime(end)} 晚于后续 ${nextKey} 开始 ${formatTime(nStart)}` });
        }
      }
    }

    if (sMin !== null && eMin !== null && Array.isArray(rec.data?.参与人物)) {
      const locScope = String(rec.data?.事件地点 || '').split('/').slice(0, 3).join('/');
      for (const ch of rec.data.参与人物) {
        const arr = charIntervals.get(ch) || [];
        arr.push({ key: rec.key, sMin, eMin, locScope, span: `${formatTime(start)}~${formatTime(end)}` });
        charIntervals.set(ch, arr);
      }
    }
  }

  for (const [ch, list] of charIntervals.entries()) {
    list.sort((a, b) => a.sMin - b.sMin);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1], cur = list[i];
      if (cur.sMin < prev.eMin && prev.locScope && cur.locScope && prev.locScope !== cur.locScope) {
        issues.push({
          level: 'warn',
          type: 'character-bilocation',
          key: `${prev.key} <-> ${cur.key}`,
          detail: `${ch} 同刻分身: ${prev.locScope} (${prev.span}) vs ${cur.locScope} (${cur.span})`,
        });
      }
    }
  }

  return { checked: all.length, errors: issues.filter(i => i.level === 'error'), warnings: issues.filter(i => i.level === 'warn') };
}
