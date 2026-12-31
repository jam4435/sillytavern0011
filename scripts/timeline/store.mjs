import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  WUXIA_DAYS_PER_MONTH,
  WUXIA_HOURS_PER_DAY,
  WUXIA_MINUTES_PER_DAY,
  WUXIA_MINUTES_PER_HOUR,
  WUXIA_MONTHS_PER_YEAR,
  totalMinutesToWuxiaCalendarTime,
  wuxiaCalendarTimeToTotalMinutes,
} from '../../src/shared/wuxiaCalendar.js';

export const DEFAULT_EVENTS_DIR = path.resolve(process.cwd(), '世界书', '金庸群侠传1', '世界书');

const CN_NUM = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function parseChineseNumber(str) {
  if (/^\d+$/.test(str)) return Number(str);
  let total = 0;
  let current = 0;
  for (const ch of str) {
    if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (Object.hasOwn(CN_NUM, ch)) {
      current = CN_NUM[ch];
    }
  }
  return total + current;
}

export function parseEventKeyMeta(key) {
  const m = key.match(/^([\u4e00-\u9fa5]{2})第([零一二三四五六七八九十百\d]+)回(\d{2})-(.+)$/u);
  if (!m) return null;
  const chapterNum = parseChineseNumber(m[2]);
  const seq = Number(m[3]);
  return {
    book: m[1],
    chapterLabel: `${m[1]}第${m[2]}回`,
    chapterNum,
    seq,
    isDebut: seq === 0,
    title: m[4],
  };
}

export function isTimeObject(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      ['年', '月', '日', '时'].every(k => Number.isFinite(Number(obj[k]))),
  );
}

export function validateTimeObject(t) {
  if (!isTimeObject(t)) return '缺少有效的年/月/日/时字段';
  const y = Number(t.年), mo = Number(t.月), d = Number(t.日), h = Number(t.时), mi = Number(t.分 ?? 0);
  if (!Number.isInteger(y) || y <= 0) return `非法年份: ${t.年}`;
  if (!Number.isInteger(mo) || mo < 1 || mo > WUXIA_MONTHS_PER_YEAR) return `非法月份: ${t.月}`;
  if (!Number.isInteger(d) || d < 1 || d > WUXIA_DAYS_PER_MONTH) return `非法日期: ${t.日}`;
  if (!Number.isInteger(h) || h < 0 || h >= WUXIA_HOURS_PER_DAY) return `非法小时: ${t.时}`;
  if (!Number.isInteger(mi) || mi < 0 || mi >= WUXIA_MINUTES_PER_HOUR) return `非法分钟: ${t.分}`;
  return null;
}

export function normalizeTimeObject(t, preserveType = false) {
  const out = {
    ...(preserveType && t?.类型 ? { 类型: t.类型 } : {}),
    年: Number(t.年),
    月: Number(t.月),
    日: Number(t.日),
    时: Number(t.时),
    分: Number(t.分 ?? 0),
  };
  return out;
}

export function formatTime(t) {
  if (!isTimeObject(t)) return '（无时间）';
  return `${t.年}/${String(t.月).padStart(2, '0')}/${String(t.日).padStart(2, '0')} ${String(t.时).padStart(2, '0')}:${String(t.分 ?? 0).padStart(2, '0')}`;
}

export function shiftTimeMinutes(t, deltaMinutes) {
  const next = totalMinutesToWuxiaCalendarTime(wuxiaCalendarTimeToTotalMinutes(t) + deltaMinutes);
  return { ...(t?.类型 ? { 类型: t.类型 } : {}), ...next };
}

export function shiftTimeDays(t, days) {
  return shiftTimeMinutes(t, days * WUXIA_MINUTES_PER_DAY);
}

export function findPrimaryTriggerTime(cond) {
  if (!cond || typeof cond !== 'object') return null;
  if (cond.类型 === '时间' && isTimeObject(cond)) return cond;
  if (Array.isArray(cond.条件)) {
    for (const sub of cond.条件) {
      const found = findPrimaryTriggerTime(sub);
      if (found) return found;
    }
  }
  return null;
}

export function shiftConditionTimes(cond, deltaMinutes) {
  if (!cond || typeof cond !== 'object') return cond;
  if (Array.isArray(cond)) return cond.map(item => shiftConditionTimes(item, deltaMinutes));
  if (cond.类型 === '时间' && isTimeObject(cond)) return shiftTimeMinutes(cond, deltaMinutes);
  const copy = { ...cond };
  if (Array.isArray(copy.条件)) copy.条件 = copy.条件.map(sub => shiftConditionTimes(sub, deltaMinutes));
  return copy;
}

export function compareEventOrder(a, b) {
  const ta = findPrimaryTriggerTime(a.data?.触发条件);
  const tb = findPrimaryTriggerTime(b.data?.触发条件);
  const ma = ta ? wuxiaCalendarTimeToTotalMinutes(ta) : Number.MAX_SAFE_INTEGER;
  const mb = tb ? wuxiaCalendarTimeToTotalMinutes(tb) : Number.MAX_SAFE_INTEGER;
  if (ma !== mb) return ma - mb;
  if (a.meta && b.meta) {
    if (a.meta.book !== b.meta.book) return a.meta.book.localeCompare(b.meta.book, 'zh-CN');
    if (a.meta.chapterNum !== b.meta.chapterNum) return a.meta.chapterNum - b.meta.chapterNum;
    return a.meta.seq - b.meta.seq;
  }
  return a.key.localeCompare(b.key, 'zh-CN');
}

export function loadEventRecords(eventsDir = DEFAULT_EVENTS_DIR) {
  const records = new Map();
  for (const file of fs.readdirSync(eventsDir)) {
    if (!file.endsWith('.yaml')) continue;
    const key = file.slice(0, -5);
    const meta = parseEventKeyMeta(key);
    if (!meta) continue;
    const fullPath = path.join(eventsDir, file);
    const raw = fs.readFileSync(fullPath, 'utf8');
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      data = parseYaml(raw);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    records.set(key, { key, file, fullPath, meta, data });
  }
  return records;
}

export function filterEventRecords(records, { book, fromChapter, toChapter, includeDebut = false } = {}) {
  return [...records.values()]
    .filter(rec => {
      if (!includeDebut && rec.meta.isDebut) return false;
      if (book && rec.meta.book !== book) return false;
      if (Number.isFinite(fromChapter) && rec.meta.chapterNum < fromChapter) return false;
      if (Number.isFinite(toChapter) && rec.meta.chapterNum > toChapter) return false;
      return true;
    })
    .sort(compareEventOrder);
}

export function applyFileMutations(eventsDir, { writes = [], deletes = [] }, { apply = false } = {}) {
  if (!apply) return { applied: false, written: writes.length, deleted: deletes.length };
  for (const { key, data } of writes) {
    const target = path.join(eventsDir, `${key}.yaml`);
    fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }
  for (const key of deletes) {
    const target = path.join(eventsDir, `${key}.yaml`);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }
  return { applied: true, written: writes.length, deleted: deletes.length };
}
