import { describe, expect, it, vi } from 'vitest';

const emitMock = vi.fn(async () => ({}));
vi.mock('../../shared/directVariableWrite', () => ({
  emitSourcedEraVariableWriteAndWait: (...args: unknown[]) => emitMock(...args),
}));

import {
  buildFactionBetrayUserMessage,
  buildFactionPromotionUserMessage,
  buildJoinFactionUserMessage,
  buildRequestTaskUserMessage,
  claimFactionTaskReward,
  getFactionCandidateLocations,
  getSectByName,
  isPrerequisiteMasteryMet,
  isRealmRequirementMet,
  quoteMartialArtLearn,
} from './factionManager';
import type { InitialAttributes, SectMartialNode } from '../types';

const BASE_ATTRS: InitialAttributes = { 臂力: 15, 根骨: 15, 机敏: 15, 悟性: 15, 洞察: 15, 风姿: 10, 福缘: 10 };

const SAMPLE_NODE: SectMartialNode = {
  节点ID: '全真教::全真剑法',
  功法: '全真剑法',
  传承层级: '进阶',
  分支: '剑道',
  是否共通: false,
  前置节点: [{ 节点ID: '全真教::金雁功', 最低掌握程度: '略有小成', 关系: '前置' }],
  学习限制: {
    最低传承资格: '内门弟子',
    最低境界: '二流初期',
    属性门槛: { 悟性: 12 },
    特别条件: [],
  },
};

describe('factionManager 宗门传承前置、地点与分模型契约', () => {
  it('兼容英文 mastery 与中文 掌握程度，且严格比对五阶熟练度', () => {
    expect(isPrerequisiteMasteryMet({ 金雁功: { mastery: '初窥门径' } }, '金雁功', '略有小成')).toBe(false);
    expect(isPrerequisiteMasteryMet({ 金雁功: { mastery: '略有小成' } }, '金雁功', '略有小成')).toBe(true);
    expect(isPrerequisiteMasteryMet({ 金雁功: { mastery: '炉火纯青' } }, '金雁功', '略有小成')).toBe(true);
    expect(isPrerequisiteMasteryMet({ 金雁功: { 掌握程度: '融会贯通' } }, '金雁功', '略有小成')).toBe(true);
  });

  it('quoteMartialArtLearn 正确校验境界门槛、英文 mastery 与禁修天赋', () => {
    const lowRealm = quoteMartialArtLearn({
      sectName: '全真教',
      node: SAMPLE_NODE,
      userCultivation: 1000,
      userContribution: 500,
      knownMartialArts: { 金雁功: { mastery: '略有小成' } },
      initialAttributes: BASE_ATTRS,
      userRealm: '三流圆满',
    });
    expect(lowRealm.canLearn).toBe(false);
    expect(lowRealm.reason).toContain('二流初期');

    const ok = quoteMartialArtLearn({
      sectName: '全真教',
      node: SAMPLE_NODE,
      userCultivation: 1000,
      userContribution: 500,
      knownMartialArts: { 金雁功: { mastery: '融会贯通' } },
      initialAttributes: BASE_ATTRS,
      userRealm: '二流初期',
      userTraits: ['根骨清奇'],
    });
    expect(ok.canLearn).toBe(true);
    expect(isRealmRequirementMet('二流中期', '二流')).toBe(true);
    expect(isRealmRequirementMet('三流圆满', '二流')).toBe(false);
  });

  it('差事领奖对包裹已有同名物品走数量叠加 update 而非冲突 insert', async () => {
    emitMock.mockClear();
    (globalThis as any).getVariables = vi.fn(async () => ({
      stat_data: {
        user数据: {
          修为: 100,
          势力: { 丐帮: { 贡献: 20 } },
          包裹: { 铜钱: { 类型: '杂物', 品阶: '凡品', 物品描述: '流通铜钱。', 数量: 50 } },
        },
      },
    }));

    const res = await claimFactionTaskReward('丐帮巡防', {
      所属势力: '丐帮',
      任务详情: '巡防',
      任务地点: '大宋/临安府/临安城',
      任务执行情况: '已完成',
      任务奖励: {
        贡献增量: 30,
        修为增量: 50,
        获得物品: {
          铜钱: { 类型: '杂物', 品阶: '凡品', 物品描述: '流通铜钱。', 数量: 200 },
          打狗棒秘录残页: { 类型: '杂物', 品阶: '精品', 物品描述: '残页', 数量: 1 },
        },
      },
    });

    expect(res.success).toBe(true);
    const call = emitMock.mock.calls[0]?.[0] as any;
    const ops = call.detail.operations as Array<{ type: string; payload: any }>;
    expect(ops.some(op => op.type === 'update' && op.payload?.user数据?.包裹?.铜钱?.数量 === 250)).toBe(true);
    expect(ops.some(op => op.type === 'insert' && op.payload?.user数据?.包裹?.打狗棒秘录残页?.数量 === 1)).toBe(true);
  });

  it('丐帮地点不再包含非法“临安酒楼”，且势力交互消息不再向正文模型输出 <Variable*>', () => {
    const gaibang = getSectByName('丐帮')!;
    const locs = getFactionCandidateLocations(gaibang);
    expect(locs).not.toContain('大宋/临安府/临安酒楼');
    expect(locs).toContain('大宋/临安府/临安城');

    const prompts = [
      buildJoinFactionUserMessage(gaibang, '墨逸'),
      buildRequestTaskUserMessage(gaibang, '墨逸', '三流初期'),
      buildFactionPromotionUserMessage('墨逸', gaibang, '入门弟子', '外门弟子'),
      buildFactionBetrayUserMessage('墨逸', gaibang, '入门弟子'),
    ];
    for (const text of prompts) {
      expect(text).not.toMatch(/<Variable(?:Insert|Edit|Delete)>/i);
    }
  });
});
