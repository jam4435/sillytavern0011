import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyFileMutations, loadEventRecords } from '../scripts/timeline/store.mjs';
import { exportBrief, planRepack, planShift } from '../scripts/timeline/ops.mjs';
import { planMerge, validateTimeline } from '../scripts/timeline/merge-and-validate.mjs';

const tempDirs = [];

function makeFixtureDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuxia-timeline-test-'));
  tempDirs.push(dir);
  for (const [key, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, `${key}.yaml`), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }
  return dir;
}

function makeEvent({ start, end, location = '大宋/擂鼓山/聋哑谷/棋局石壁', participants = ['苏星河'], next = {}, summary = '概要', update = {} }) {
  return {
    事件地点: location,
    触发条件: { 类型: '时间', ...start },
    事件结束时间: end,
    事件引子: '引子',
    事件详情: '详情',
    事件概要: summary,
    insert: {},
    update,
    后续事件: next,
    参与人物: participants,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('wuxia-timeline-tool', () => {
  it('exportBrief 按回目导出精简识别包并过滤登场事件', () => {
    const dir = makeFixtureDir({
      '天龙第三十一回00-人物登场': {
        事件类型: '登场事件',
        触发条件: { 类型: '时间', 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
      },
      '天龙第三十一回01-设局': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
        summary: '苏星河设局',
        update: { 慕容复: { 状态: '入魔' } },
      }),
    });
    const brief = exportBrief(loadEventRecords(dir), { book: '天龙', fromChapter: 31, toChapter: 31 });
    expect(brief).toHaveLength(1);
    expect(brief[0]).toMatchObject({
      key: '天龙第三十一回01-设局',
      durationMinutes: 60,
      summary: '苏星河设局',
      stateChanges: ['update:慕容复(状态=入魔)'],
    });
  });

  it('planShift 支持按天平移、--until 截止、空档自动吸收并联动登场时间', () => {
    const dir = makeFixtureDir({
      '天龙第三十一回00-人物登场': {
        事件类型: '登场事件',
        触发条件: { 类型: '时间', 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
      },
      '天龙第三十一回01-事件甲': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
      }),
      '天龙第三十一回02-事件乙': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 11, 分: 0 },
      }),
      '天龙第三十三回01-十日后': makeEvent({
        start: { 年: 1203, 月: 3, 日: 25, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 25, 时: 10, 分: 0 },
      }),
    });
    const records = loadEventRecords(dir);
    const plan = planShift(records, {
      book: '天龙',
      from: '天龙第三十一回01-事件甲',
      days: 2,
      stopAtGapDays: 7,
    });
    expect(plan.stopReason).toContain('absorbed-by-gap');
    const writtenKeys = plan.writes.map(w => w.key);
    expect(writtenKeys).toContain('天龙第三十一回01-事件甲');
    expect(writtenKeys).toContain('天龙第三十一回02-事件乙');
    expect(writtenKeys).toContain('天龙第三十一回00-人物登场');
    expect(writtenKeys).not.toContain('天龙第三十三回01-十日后');
    const shifted = plan.writes.find(w => w.key === '天龙第三十一回01-事件甲');
    expect(shifted.data.触发条件.日).toBe(15);
  });

  it('planRepack 顺排时长并在撞上下游时算出建议整天平移量', () => {
    const dir = makeFixtureDir({
      '天龙第三十一回01-甲': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
      }),
      '天龙第三十一回02-乙': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 11, 分: 0 },
      }),
    });
    const res = planRepack(loadEventRecords(dir), {
      keys: ['天龙第三十一回01-甲'],
      startTime: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
      durationsMinutes: [180],
    });
    expect(res.collision).toMatchObject({
      nextEvent: '天龙第三十一回02-乙',
      overlapMinutes: 60,
      suggestedShiftDays: 1,
    });
  });

  it('planMerge 合并事件、重定向前后引用，且 dry-run 绝不改磁盘', () => {
    const dir = makeFixtureDir({
      '天龙第三十一回01-前驱': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
        next: { '天龙第三十一回02-拔剑': '引子' },
      }),
      '天龙第三十一回02-拔剑': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 0 },
        participants: ['慕容复', '苏星河'],
        next: { '天龙第三十一回03-救人': '引子' },
      }),
      '天龙第三十一回03-救人': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 11, 分: 0 },
        participants: ['段誉', '慕容复'],
        next: { '天龙第三十一回04-后继': '引子' },
      }),
      '天龙第三十一回04-后继': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 12, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 13, 分: 0 },
      }),
    });

    const records = loadEventRecords(dir);
    const mergePlan = planMerge(records, {
      merges: [
        {
          sourceKeys: ['天龙第三十一回02-拔剑', '天龙第三十一回03-救人'],
          newKey: '天龙第三十一回02-慕容入魔与神剑救人',
          startTime: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
          endTime: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 30 },
          summary: '精炼合并概要',
        },
      ],
    });

    // dry-run 不写盘
    applyFileMutations(dir, mergePlan, { apply: false });
    expect(fs.existsSync(path.join(dir, '天龙第三十一回02-拔剑.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '天龙第三十一回02-慕容入魔与神剑救人.yaml'))).toBe(false);

    // apply 落盘
    applyFileMutations(dir, mergePlan, { apply: true });
    expect(fs.existsSync(path.join(dir, '天龙第三十一回02-拔剑.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '天龙第三十一回03-救人.yaml'))).toBe(false);
    const nextRecords = loadEventRecords(dir);
    const merged = nextRecords.get('天龙第三十一回02-慕容入魔与神剑救人');
    expect(merged.data.参与人物).toEqual(['慕容复', '苏星河', '段誉']);
    expect(Object.keys(merged.data.后续事件)).toEqual(['天龙第三十一回04-后继']);
    const prev = nextRecords.get('天龙第三十一回01-前驱');
    expect(Object.keys(prev.data.后续事件)).toEqual(['天龙第三十一回02-慕容入魔与神剑救人']);
    expect(validateTimeline(nextRecords).errors).toEqual([]);
  });

  it('planMerge 支持 biographies 重写并保留原有非经历 insert 资产，同时自动前移 00-人物登场', () => {
    const dir = makeFixtureDir({
      '天龙第三十二回00-人物登场': {
        事件类型: '登场事件',
        触发条件: { 类型: '时间', 年: 1203, 月: 3, 日: 13, 时: 18, 分: 0 },
      },
      '天龙第三十二回01-传功': {
        ...makeEvent({
          start: { 年: 1203, 月: 3, 日: 13, 时: 18, 分: 0 },
          end: { 年: 1203, 月: 3, 日: 13, 时: 20, 分: 0 },
          participants: ['虚竹', '无崖子'],
          next: { '天龙第三十二回02-授环': '引子' },
          update: { 虚竹: { 境界: '一流初期' } },
        }),
        insert: {
          虚竹: { 人物经历: { '天龙第三十二回01-传功': '旧经历一' }, 重要物品: { 七宝指环: '掌门信物' } },
        },
      },
      '天龙第三十二回02-授环': {
        ...makeEvent({
          start: { 年: 1203, 月: 3, 日: 13, 时: 20, 分: 0 },
          end: { 年: 1203, 月: 3, 日: 13, 时: 22, 分: 0 },
          participants: ['虚竹', '无崖子'],
          update: { 无崖子: { 状态: '死亡' } },
        }),
        insert: {
          虚竹: { 人物经历: { '天龙第三十二回02-授环': '旧经历二' }, 身份: '逍遥派掌门' },
        },
      },
    });
    const records = loadEventRecords(dir);
    const plan = planMerge(records, {
      merges: [
        {
          sourceKeys: ['天龙第三十二回01-传功', '天龙第三十二回02-授环'],
          newKey: '天龙第三十二回01-传功授环坐化',
          startTime: { 年: 1203, 月: 3, 日: 13, 时: 12, 分: 30 },
          endTime: { 年: 1203, 月: 3, 日: 13, 时: 14, 分: 0 },
          biographies: { 虚竹: '精炼后的虚竹传功授环经历' },
        },
      ],
    });
    expect(plan.syncedDebuts).toEqual([
      { key: '天龙第三十二回00-人物登场', before: '1203/03/13 18:00', after: '1203/03/13 12:30' },
    ]);
    const merged = plan.writes.find(w => w.key === '天龙第三十二回01-传功授环坐化');
    expect(merged.data.insert.虚竹).toEqual({
      人物经历: { '天龙第三十二回01-传功授环坐化': '精炼后的虚竹传功授环经历' },
      重要物品: { 七宝指环: '掌门信物' },
      身份: '逍遥派掌门',
    });
    expect(merged.data.update).toEqual({ 虚竹: { 境界: '一流初期' }, 无崖子: { 状态: '死亡' } });
    applyFileMutations(dir, plan, { apply: true });
    expect(validateTimeline(loadEventRecords(dir)).errors).toEqual([]);
  });

  it('validateTimeline 捕获断链、登场滞后与同人同刻异地分身', () => {
    const dir = makeFixtureDir({
      '天龙第一回00-人物登场': {
        事件类型: '登场事件',
        触发条件: { 类型: '时间', 年: 1203, 月: 3, 日: 15, 时: 8, 分: 0 },
      },
      '天龙第一回01-甲': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 8, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 10, 分: 0 },
        location: '大宋/擂鼓山/聋哑谷',
        participants: ['段誉'],
        next: { '天龙第一回99-不存在': '断链' },
      }),
      '天龙第一回02-乙': makeEvent({
        start: { 年: 1203, 月: 3, 日: 13, 时: 9, 分: 0 },
        end: { 年: 1203, 月: 3, 日: 13, 时: 11, 分: 0 },
        location: '大理/点苍山/天龙寺',
        participants: ['段誉'],
      }),
    });
    const res = validateTimeline(loadEventRecords(dir));
    expect(res.errors.map(e => e.type)).toEqual(expect.arrayContaining(['debut-after-event', 'broken-next-ref']));
    expect(res.warnings.map(w => w.type)).toContain('character-bilocation');
  });
});
