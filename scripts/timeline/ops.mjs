import {
  WUXIA_MINUTES_PER_DAY,
  WUXIA_MINUTES_PER_HOUR,
  wuxiaCalendarTimeToTotalMinutes,
} from '../../src/shared/wuxiaCalendar.js';
import {
  compareEventOrder,
  filterEventRecords,
  findPrimaryTriggerTime,
  formatTime,
  isTimeObject,
  shiftConditionTimes,
  shiftTimeMinutes,
} from './store.mjs';

function summarizeStateChanges(data) {
  const out = [];
  for (const bucket of ['update', 'delete']) {
    const map = data?.[bucket];
    if (!map || typeof map !== 'object') continue;
    for (const [char, patch] of Object.entries(map)) {
      if (!patch || typeof patch !== 'object') continue;
      const fields = Object.entries(patch)
        .filter(([k]) => k !== '人物经历')
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
      if (fields.length > 0) out.push(`${bucket}:${char}(${fields.join(', ')})`);
    }
  }
  return out;
}

export function exportBrief(records, filter = {}) {
  const list = filterEventRecords(records, { ...filter, includeDebut: false });
  return list.map(rec => {
    const start = findPrimaryTriggerTime(rec.data?.触发条件);
    const end = isTimeObject(rec.data?.事件结束时间) ? rec.data.事件结束时间 : null;
    const durationMinutes =
      start && end ? wuxiaCalendarTimeToTotalMinutes(end) - wuxiaCalendarTimeToTotalMinutes(start) : null;
    return {
      key: rec.key,
      book: rec.meta.book,
      chapter: rec.meta.chapterLabel,
      chapterNum: rec.meta.chapterNum,
      seq: rec.meta.seq,
      start: formatTime(start),
      end: formatTime(end),
      durationMinutes,
      location: rec.data?.事件地点 || '',
      participants: Array.isArray(rec.data?.参与人物) ? rec.data.参与人物 : [],
      summary: rec.data?.事件概要 || '',
      stateChanges: summarizeStateChanges(rec.data),
      nextEvents: rec.data?.后续事件
        ? (typeof rec.data.后续事件.事件名 === 'string'
            ? [rec.data.后续事件.事件名]
            : Object.keys(rec.data.后续事件))
        : [],
    };
  });
}

export function planShift(records, options) {
  const { book, from, until, days = 0, hours = 0, stopAtGapDays = null, syncDebut = true } = options;
  const deltaMinutes = Math.round(Number(days) * WUXIA_MINUTES_PER_DAY + Number(hours) * WUXIA_MINUTES_PER_HOUR);
  if (!Number.isFinite(deltaMinutes) || deltaMinutes === 0) {
    throw new Error('平移量必须为非零的 --days 或 --hours');
  }

  const ordinary = filterEventRecords(records, { book, includeDebut: false });
  const startIdx = from ? ordinary.findIndex(r => r.key === from) : 0;
  if (startIdx === -1) throw new Error(`找不到起始事件: ${from}`);

  const selected = [];
  let stopReason = 'end-of-scope';
  let prevEndMin = null;

  for (let i = startIdx; i < ordinary.length; i++) {
    const rec = ordinary[i];
    const startT = findPrimaryTriggerTime(rec.data?.触发条件);
    const endT = isTimeObject(rec.data?.事件结束时间) ? rec.data.事件结束时间 : startT;
    const startMin = startT ? wuxiaCalendarTimeToTotalMinutes(startT) : null;

    if (
      i > startIdx &&
      Number.isFinite(stopAtGapDays) &&
      stopAtGapDays > 0 &&
      prevEndMin !== null &&
      startMin !== null &&
      startMin - prevEndMin >= stopAtGapDays * WUXIA_MINUTES_PER_DAY
    ) {
      stopReason = `absorbed-by-gap(>=${stopAtGapDays}d before ${rec.key})`;
      break;
    }

    selected.push(rec);
    if (endT) prevEndMin = wuxiaCalendarTimeToTotalMinutes(endT);

    if (until && rec.key === until) {
      stopReason = `reached-until(${until})`;
      break;
    }
  }

  if (until && !selected.some(r => r.key === until)) {
    throw new Error(`在起始事件之后未找到终止事件: ${until}`);
  }

  const writes = [];
  const diffs = [];
  const touchedChapters = new Set();

  for (const rec of selected) {
    touchedChapters.add(`${rec.meta.book}:${rec.meta.chapterNum}`);
    const oldStart = findPrimaryTriggerTime(rec.data?.触发条件);
    const oldEnd = isTimeObject(rec.data?.事件结束时间) ? rec.data.事件结束时间 : null;
    const nextData = structuredClone(rec.data);
    nextData.触发条件 = shiftConditionTimes(nextData.触发条件, deltaMinutes);
    if (isTimeObject(nextData.事件结束时间)) {
      nextData.事件结束时间 = shiftTimeMinutes(nextData.事件结束时间, deltaMinutes);
    }
    const newStart = findPrimaryTriggerTime(nextData.触发条件);
    const newEnd = isTimeObject(nextData.事件结束时间) ? nextData.事件结束时间 : null;
    writes.push({ key: rec.key, data: nextData });
    diffs.push({
      key: rec.key,
      before: `${formatTime(oldStart)} ~ ${formatTime(oldEnd)}`,
      after: `${formatTime(newStart)} ~ ${formatTime(newEnd)}`,
    });
  }

  if (syncDebut) {
    const debuts = [...records.values()]
      .filter(r => r.meta.isDebut && touchedChapters.has(`${r.meta.book}:${r.meta.chapterNum}`))
      .sort(compareEventOrder);
    for (const debut of debuts) {
      const oldStart = findPrimaryTriggerTime(debut.data?.触发条件);
      const nextData = structuredClone(debut.data);
      nextData.触发条件 = shiftConditionTimes(nextData.触发条件, deltaMinutes);
      writes.push({ key: debut.key, data: nextData });
      diffs.push({
        key: debut.key,
        before: `${formatTime(oldStart)} (登场)`,
        after: `${formatTime(findPrimaryTriggerTime(nextData.触发条件))} (登场)`,
      });
    }
  }

  return { deltaMinutes, stopReason, writes, deletes: [], diffs };
}

export function planRepack(records, { keys, startTime, durationsMinutes }) {
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('repack 需要非空的事件 keys 列表');
  if (!isTimeObject(startTime)) throw new Error('repack 需要有效的 startTime');
  if (!Array.isArray(durationsMinutes) || durationsMinutes.length !== keys.length) {
    throw new Error('durationsMinutes 长度必须与 keys 一致');
  }

  let cursorMin = wuxiaCalendarTimeToTotalMinutes(startTime);
  const writes = [];
  const diffs = [];
  let lastBook = null;

  for (let i = 0; i < keys.length; i++) {
    const rec = records.get(keys[i]);
    if (!rec) throw new Error(`找不到事件: ${keys[i]}`);
    lastBook = rec.meta.book;
    const dur = Math.round(Number(durationsMinutes[i]));
    if (!Number.isFinite(dur) || dur <= 0) throw new Error(`非法时长(${keys[i]}): ${durationsMinutes[i]}`);

    const oldStart = findPrimaryTriggerTime(rec.data?.触发条件);
    const oldEnd = isTimeObject(rec.data?.事件结束时间) ? rec.data.事件结束时间 : null;
    const nextStartMin = cursorMin;
    const nextEndMin = cursorMin + dur;
    cursorMin = nextEndMin;

    const nextData = structuredClone(rec.data);
    const startDelta = oldStart ? nextStartMin - wuxiaCalendarTimeToTotalMinutes(oldStart) : 0;
    nextData.触发条件 = oldStart
      ? shiftConditionTimes(nextData.触发条件, startDelta)
      : { 类型: '时间', ...shiftTimeMinutes(startTime, nextStartMin - wuxiaCalendarTimeToTotalMinutes(startTime)) };
    nextData.事件结束时间 = shiftTimeMinutes(startTime, nextEndMin - wuxiaCalendarTimeToTotalMinutes(startTime));

    writes.push({ key: rec.key, data: nextData });
    diffs.push({
      key: rec.key,
      before: `${formatTime(oldStart)} ~ ${formatTime(oldEnd)}`,
      after: `${formatTime(findPrimaryTriggerTime(nextData.触发条件))} ~ ${formatTime(nextData.事件结束时间)}`,
    });
  }

  // 检测尾事件结束时间是否撞上同书下一个未重排事件
  const keySet = new Set(keys);
  const lastRec = records.get(keys[keys.length - 1]);
  const lastOrigEnd = findPrimaryTriggerTime(lastRec.data?.触发条件);
  const lastOrigMin = lastOrigEnd ? wuxiaCalendarTimeToTotalMinutes(lastOrigEnd) : 0;
  const downstream = filterEventRecords(records, { book: lastBook, includeDebut: false }).find(r => {
    if (keySet.has(r.key)) return false;
    const st = findPrimaryTriggerTime(r.data?.触发条件);
    return st && wuxiaCalendarTimeToTotalMinutes(st) > lastOrigMin;
  });

  let collision = null;
  if (downstream) {
    const downStart = findPrimaryTriggerTime(downstream.data?.触发条件);
    const downMin = wuxiaCalendarTimeToTotalMinutes(downStart);
    if (cursorMin > downMin) {
      const overlapMinutes = cursorMin - downMin;
      collision = {
        nextEvent: downstream.key,
        nextStart: formatTime(downStart),
        overlapMinutes,
        suggestedShiftDays: Math.ceil(overlapMinutes / WUXIA_MINUTES_PER_DAY),
      };
    }
  }

  return { writes, deletes: [], diffs, collision };
}
