#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_EVENTS_DIR,
  applyFileMutations,
  loadEventRecords,
  parseEventKeyMeta,
} from './timeline/store.mjs';
import { exportBrief, planRepack, planShift } from './timeline/ops.mjs';
import { planMerge, validateTimeline } from './timeline/merge-and-validate.mjs';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i++;
    }
  }
  return { command, opts };
}

function parseTimeArg(raw) {
  const m = String(raw || '').match(/^(\d{3,4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2})$/);
  if (!m) throw new Error(`无效时间格式（需要 YYYY/MM/DD HH:MM）: ${raw}`);
  return { 年: Number(m[1]), 月: Number(m[2]), 日: Number(m[3]), 时: Number(m[4]), 分: Number(m[5]) };
}

function buildOverlayRecords(records, { writes, deletes }) {
  const next = new Map(records);
  for (const key of deletes) next.delete(key);
  for (const { key, data } of writes) {
    const prev = next.get(key);
    const meta = parseEventKeyMeta(key) || {
      book: key.slice(0, 2),
      chapterLabel: key.split('-')[0].replace(/\d+$/, ''),
      chapterNum: 0,
      seq: Number(key.match(/回(\d{2})-/)?.[1] || 1),
      isDebut: key.includes('00-人物登场'),
      title: key.split('-').slice(1).join('-'),
    };
    next.set(key, prev ? { ...prev, data } : { key, file: `${key}.yaml`, fullPath: '', meta, data });
  }
  return next;
}

export function runCli(argv = process.argv.slice(2)) {
  const { command, opts } = parseArgs(argv);
  const eventsDir = opts.dir ? path.resolve(opts.dir) : DEFAULT_EVENTS_DIR;
  const apply = opts.apply === true;
  const records = loadEventRecords(eventsDir);

  if (command === 'export-brief') {
    const filter = {
      book: opts.book,
      fromChapter: opts['from-chapter'] ? Number(opts['from-chapter']) : undefined,
      toChapter: opts['to-chapter'] ? Number(opts['to-chapter']) : undefined,
    };
    const items = exportBrief(records, filter);
    const output = JSON.stringify({ count: items.length, filter, events: items }, null, 2);
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.out), `${output}\n`, 'utf8');
      console.log(`已导出 ${items.length} 条事件识别包到: ${path.resolve(opts.out)}`);
    } else {
      console.log(output);
    }
    return { count: items.length, items };
  }

  if (command === 'validate') {
    const filter = {
      book: opts.book,
      fromChapter: opts['from-chapter'] ? Number(opts['from-chapter']) : undefined,
      toChapter: opts['to-chapter'] ? Number(opts['to-chapter']) : undefined,
    };
    const res = validateTimeline(records, filter);
    console.log(`校验完成：共检查 ${res.checked} 条事件 | 错误 ${res.errors.length} | 警告 ${res.warnings.length}`);
    for (const e of res.errors.slice(0, 20)) console.log(`  [ERROR][${e.type}] ${e.key}: ${e.detail}`);
    for (const w of res.warnings.slice(0, 20)) console.log(`  [WARN][${w.type}] ${w.key}: ${w.detail}`);
    return res;
  }

  if (command === 'shift') {
    const plan = planShift(records, {
      book: opts.book,
      from: opts.from,
      until: opts.until,
      days: opts.days ? Number(opts.days) : 0,
      hours: opts.hours ? Number(opts.hours) : 0,
      stopAtGapDays: opts['stop-at-gap-days'] ? Number(opts['stop-at-gap-days']) : null,
      syncDebut: opts['no-sync-debut'] !== true,
    });
    const postCheck = validateTimeline(buildOverlayRecords(records, plan), { book: opts.book });
    const res = applyFileMutations(eventsDir, plan, { apply });
    console.log(`[shift][${apply ? 'APPLY' : 'DRY-RUN'}] 影响 ${plan.writes.length} 个文件 | 截止原因: ${plan.stopReason}`);
    for (const d of plan.diffs.slice(0, 25)) console.log(`  ${d.key}: ${d.before}  ==>  ${d.after}`);
    if (plan.diffs.length > 25) console.log(`  ... 其余 ${plan.diffs.length - 25} 条省略`);
    console.log(`平移后校验: 错误 ${postCheck.errors.length} | 警告 ${postCheck.warnings.length}`);
    return { plan, postCheck, ...res };
  }

  if (command === 'repack') {
    const keys = String(opts.keys || '').split(',').map(s => s.trim()).filter(Boolean);
    const durationsMinutes = String(opts.durations || '').split(',').map(Number);
    const startTime = parseTimeArg(opts.start);
    const plan = planRepack(records, { keys, startTime, durationsMinutes });
    const res = applyFileMutations(eventsDir, plan, { apply });
    console.log(`[repack][${apply ? 'APPLY' : 'DRY-RUN'}] 重排 ${plan.writes.length} 条事件`);
    for (const d of plan.diffs) console.log(`  ${d.key}: ${d.before}  ==>  ${d.after}`);
    if (plan.collision) {
      console.log(`  ⚠ 撞上下游事件 ${plan.collision.nextEvent} (${plan.collision.nextStart})，重叠 ${plan.collision.overlapMinutes} 分钟，建议先 shift --days ${plan.collision.suggestedShiftDays}`);
    } else {
      console.log('  ✅ 未撞上下游事件，后续时间线无需平移。');
    }
    return { plan, ...res };
  }

  if (command === 'apply-plan') {
    if (!opts.plan) throw new Error('apply-plan 需要指定 --plan <plan.json>');
    const rawPlan = JSON.parse(fs.readFileSync(path.resolve(opts.plan), 'utf8'));
    const result = planMerge(records, rawPlan);
    const postCheck = validateTimeline(buildOverlayRecords(records, result), { book: rawPlan.book });
    const mut = applyFileMutations(eventsDir, result, { apply });
    console.log(
      `[apply-plan][${apply ? 'APPLY' : 'DRY-RUN'}] 写入 ${result.writes.length} | 删除 ${result.deletes.length} | 重定向引用 ${result.redirectedRefs.length} | 同步登场时间 ${result.syncedDebuts.length}`,
    );
    for (const d of result.diffs) console.log(`  合并 [${d.sourceKeys.length}条] -> ${d.newKey} (${d.window})`);
    for (const r of result.redirectedRefs) console.log(`  [引用重定向] ${r}`);
    for (const s of result.syncedDebuts) console.log(`  [同步登场] ${s.key}: ${s.before} ==> ${s.after}`);
    console.log(`合并后校验: 错误 ${postCheck.errors.length} | 警告 ${postCheck.warnings.length}`);
    for (const e of postCheck.errors.slice(0, 10)) console.log(`  [ERROR][${e.type}] ${e.key}: ${e.detail}`);
    for (const w of postCheck.warnings.slice(0, 10)) console.log(`  [WARN][${w.type}] ${w.key}: ${w.detail}`);
    return { result, postCheck, ...mut };
  }

  console.log('用法: node scripts/wuxia-timeline-tool.mjs <export-brief|validate|shift|repack|apply-plan> [options] [--apply]');
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
