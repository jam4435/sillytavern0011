import { afterEach, describe, expect, it, vi } from 'vitest';
import { encounterFixtures } from './encounter-fixtures.mjs';
import { validateEncounterSource } from '../../scripts/lib/wuxia-encounter-contract.mjs';
import { buildPlayerRewardOperations, encounterSkillSet, normalizePlayerRewards } from './era-encounter-rewards.js';
import { evaluateEventCondition, eventVariableDependencies, validateAndNormalizeEventDefinition } from './era-event-schema.js';
import { batchEndEvents, buildPlayerParticipationEntry } from './era-event-operations.js';
import * as writes from './era-write-helper.js';
import { attachEventMetadata, deriveEventRuntimeDescriptor } from './era-utils.js';
import { buildParticipationOutcomeSyncPlan } from './era-world-events.js';

const eventName = '奇遇事件-神雕-山洪巨浪炼重剑';
const sword = { 掌握程度: '略有小成' };
const wine = { 类型: '杂物', 品阶: '凡品', 物品描述: '烈酒', 数量: 2 };
const legacy = {
  insert: { user数据: { 武功: { 左右互搏: { 掌握程度: '初窥门径' } }, 包裹: { 酒: wine } } },
  update: { user数据: { 银两: '+500', 修为: '+3000', 武功: { 玄铁剑法: sword }, 包裹: { 药: { 数量: '-1' } } } },
  delete: {},
};

describe('奇遇触发路径与依赖', () => {
  const matches = (变量: string, op: object, statData: object) => evaluateEventCondition({ 变量, ...op }, { statData });
  it('uses realm ranks, accepts both spellings and preserves old equality', () => {
    const path = 'stat_data.user数据.境界.大境界';
    for (const 境界 of ['一流中期', '一流-初期', '陆地神仙圆满']) {
      expect(matches(path, { 大于等于: '二流' }, { user数据: { 境界 } })).toBe(true);
      expect(matches(path, { 等于: '二流' }, { user数据: { 境界 } })).toBe(false);
    }
    for (const 境界 of ['三流后期', '未知', undefined]) {
      expect(matches(path, { 大于等于: '二流' }, { user数据: { 境界 } })).toBe(false);
    }
    expect(eventVariableDependencies(path)).toEqual(['user数据.境界']);
  });
  it('selects the named relationship before legacy aliases and fails closed on malformed data', () => {
    const path = '角色数据.神雕.好感';
    const check = (关系网: object) => matches(path, { 大于等于: 80 }, { user数据: { 用户名: '墨逸' }, 角色数据: { 神雕: { 关系网 } } });
    expect(check({ 墨逸: '朋友/80', User: 0 })).toBe(true);
    expect(check({ 墨逸: '朋友/70', User: 99 })).toBe(false);
    expect(check({ User: 80, 玩家: 0 })).toBe(true);
    expect(check({ 玩家: '朋友/90' })).toBe(true);
    expect(check({ 墨逸: '朋友/90点', 玩家: 90 })).toBe(false);
    expect(eventVariableDependencies(path)).toEqual(['角色数据.神雕.关系网', 'user数据.用户名']);
  });
  it('maps old skill paths, handles shorthand and ignores depleted items', () => {
    const path = 'user数据.武功.玄铁剑法.掌握程度';
    for (const 玄铁剑法 of [sword, sword.掌握程度]) {
      expect(matches(path, { 等于: sword.掌握程度 }, { user数据: { 功法: { 玄铁剑法 } } })).toBe(true);
    }
    expect(eventVariableDependencies(path)).toEqual(['user数据.功法.玄铁剑法']);
    for (const 数量 of [0, 1]) {
      expect(matches('user数据.包裹.酒', { 存在: true }, { user数据: { 包裹: { 酒: { 数量 } } } })).toBe(数量 > 0);
    }
  });
});

describe('奇遇奖励结算', () => {
  afterEach(() => vi.restoreAllMocks());
  it('validates every current encounter against the actual martial arts catalogue without generating assets', () => {
    const { arts, entries } = encounterFixtures();
    const known = encounterSkillSet(arts.map((art: { 功法名称: string }) => art.功法名称));
    expect(entries.length).toBeGreaterThanOrEqual(18);
    for (const { file, definition } of entries) {
      expect(normalizePlayerRewards(definition, known), file).toBeDefined();
      if (Object.hasOwn(definition, '玩家奖励')) validateEncounterSource(file, definition, known);
    }
  });
  it('发布校验拒绝缺失奖励、双写、旧键和未登记的功法', () => {
    const known = new Set(['玄铁剑法']);
    const source = { 玩家奖励: {}, 触发条件: { 全部: [{ 变量: 'user数据.功法.玄铁剑法.掌握程度', 存在: true }] } };
    expect(() => validateEncounterSource('例', source, known)).not.toThrow();
    expect(() => validateEncounterSource('例', {}, known)).toThrow(/缺少/);
    expect(() => validateEncounterSource('例', { ...source, update: { user数据: {} } }, known)).toThrow(/迁移/);
    expect(() => validateEncounterSource('例', source, new Set())).toThrow(/功法/);
    expect(() => validateEncounterSource('例', { ...source, 触发条件: { 变量: 'user数据.武功.剑法' } }, known)).toThrow(/未知/);
  });
  it('converts legacy rewards, deep copies the snapshot and honors explicit cancellation', () => {
    const entry = buildPlayerParticipationEntry(eventName, legacy, {}, undefined);
    expect(entry).toMatchObject({
      insert: {}, update: {}, delete: {},
      玩家奖励: { 修为增量: 3000, 获得功法: { 左右互搏之术: { 掌握程度: '初窥门径' }, 玄铁剑法: sword },
        消耗物品: { 药: 1 }, 获得物品: { 白银: { 数量: 500 }, 酒: wine } },
    });
    expect((entry.玩家奖励 as { 获得物品: { 酒: unknown } }).获得物品.酒).not.toBe(wine);
    expect(normalizePlayerRewards({ ...legacy, 玩家奖励: {} })).toEqual({});
  });
  it('rejects malformed, unsafe, unknown or negative rewards before settlement', () => {
    for (const 玩家奖励 of [{ 修为增量: -1 }, { 修为增量: '+2' }, { 消耗物品: { 酒: 0 } }, { 获得功法: { 剑: { 掌握程度: '错误' } } },
      { 获得物品: { 酒: { ...wine, 数量: 0 } } }, { 获得物品: { 酒: { ...wine, 越界字段: 1 } } },
      { 消耗物品: { constructor: 1 } }, { 银两: 1 }, null]) {
      expect(validateAndNormalizeEventDefinition(eventName, { 玩家奖励 }).valid).toBe(false);
    }
    expect(() => normalizePlayerRewards({ 玩家奖励: { 获得功法: { 未知: sword } } }, new Set())).toThrow('未知');
  });
  it('compares legacy and current outcomes by reward value rather than storage layout', () => {
    const definition = attachEventMetadata({ ...legacy, 事件概要: '得剑', 事件详情: '试剑' }, deriveEventRuntimeDescriptor(eventName));
    const entry = buildPlayerParticipationEntry(eventName, definition, {}, undefined);
    const status = (snapshot: object) => (buildParticipationOutcomeSyncPlan(
      { [eventName]: definition }, { 参与事件: { [eventName]: snapshot } },
    ).statusInserts as Record<string, string>)[eventName];
    expect(status(entry)).toBe('原定');
    expect(status({ ...entry, 玩家奖励: {} })).toBe('偏离');
    expect(status({ ...entry, 玩家奖励: { 修为增量: 1 } })).toBe('偏离');
    expect(status({ ...entry, 结局: '', 玩家奖励: {} })).toBe('未知');
    expect(status({ ...entry, update: { 神雕: { 状态: '受伤' } } })).toBe('偏离');
  });
  it('combines absolute values, only upgrades and does not consume below zero', () => {
    const user = { 修为: 100, 功法: { 甲: '初窥门径', 乙: { 掌握程度: '出神入化' } }, 包裹: { 酒: wine, 药: { 数量: 1 } } };
    const result = buildPlayerRewardOperations(user, [
      { 修为增量: 2, 获得功法: { 甲: sword, 乙: sword, 丙: sword }, 消耗物品: { 药: 2, 无: 1 } },
      { 修为增量: 5, 获得物品: { 酒: wine } },
    ]);
    expect(result).toEqual([
      { type: 'insert', payload: { user数据: { 功法: { 丙: sword } } } },
      { type: 'update', payload: { user数据: { 修为: 107, 功法: { 甲: '略有小成' }, 包裹: { 酒: { 数量: 4 } } } } },
      { type: 'delete', payload: { user数据: { 包裹: { 药: {} } } } },
    ]);
    expect(user.包裹.酒.数量).toBe(2);
  });
  it.each([
    ['旧快照', { 描述: '', 结局: '', ...legacy }, 3050],
    ['显式清空', { 描述: '', 结局: '', ...legacy, 玩家奖励: {} }, undefined],
    ['没有参与', undefined, undefined],
  ] as const)('only uses the active participation entry for %s', async (_, entry, expected) => {
    const stat = {
      user数据: { 修为: 50 }, 事件系统: { 已完成事件: {} as Record<string, number>, 进行中事件: {} },
      参与事件: entry ? { [eventName]: entry } : {},
    };
    vi.mocked(globalThis.getVariables).mockImplementation(() => ({ stat_data: stat }) as never);
    const payloads: Record<string, any>[] = [];
    vi.spyOn(writes, 'writeEraTransaction').mockImplementation(async operations => {
      payloads.push(...operations.map((op: { payload: Record<string, unknown> }) => op.payload));
      stat.事件系统.已完成事件[eventName] = entry ? 1 : 0;
      Reflect.deleteProperty(stat.参与事件, eventName);
      return true;
    });
    expect(await batchEndEvents([eventName], { [eventName]: legacy }, { silent: true })).toBe(true);
    expect(payloads.find(payload => payload.user数据?.修为)?.user数据.修为).toBe(expected);
    expect(payloads.some(payload => payload.角色数据?.user数据)).toBe(false);
    if (expected === undefined) expect(payloads.some(payload => payload.user数据)).toBe(false);
  });
  it('commits once per snapshot, skips stale completed snapshots and recomputes from a restored branch', async () => {
    const initial = {
      user数据: { 修为: 50 }, 事件系统: { 已完成事件: {} as Record<string, number>, 进行中事件: { [eventName]: {} } },
      参与事件: { [eventName]: { 描述: '', 结局: '', ...legacy, 玩家奖励: { 修为增量: 25 } } },
    };
    let stat = structuredClone(initial);
    vi.mocked(globalThis.getVariables).mockImplementation(() => ({ stat_data: stat }) as never);
    const awarded: number[] = [];
    vi.spyOn(writes, 'writeEraTransaction').mockImplementation(async operations => {
      for (const op of operations) {
        if (op.payload.user数据) awarded.push(stat.user数据.修为 = op.payload.user数据.修为);
        expect(op.payload.角色数据?.user数据).toBeUndefined();
      }
      stat.事件系统.已完成事件[eventName] = 1;
      Reflect.deleteProperty(stat.事件系统.进行中事件, eventName);
      Reflect.deleteProperty(stat.参与事件, eventName);
      return true;
    });
    const settle = () => batchEndEvents([eventName, eventName], { [eventName]: legacy }, { silent: true });
    expect(await settle()).toBe(true);
    stat.参与事件 = structuredClone(initial.参与事件);
    expect(await settle()).toBe(true);
    expect(awarded).toEqual([75]);
    stat = structuredClone(initial);
    expect(await settle()).toBe(true);
    expect(awarded).toEqual([75, 75]);
  });
});
