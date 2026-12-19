import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planSectsBuild, runBuildSectsData } from '../scripts/build-sects-data.mjs';
import { planWorldbookSync, syncWorldbook } from '../scripts/sync-worldbook-index.mjs';

describe('maintenance scripts dry-run and anti-shrink guards', () => {
  it('sync-worldbook-index 只读规划真实世界书时保留全部系统条目且零删除', () => {
    const plan = planWorldbookSync();
    const names = new Set(plan.finalEntries.map(entry => entry.名称));

    expect(plan.guardErrors).toEqual([]);
    expect(plan.diff.removed).toEqual([]);
    expect(names.has('变量指导')).toBe(false);
    expect(names.has('对话摘要指令')).toBe(true);
    expect(names.has('记忆区')).toBe(true);
    expect(names.has('输出提示词')).toBe(true);
    expect(names.has('战斗骰子')).toBe(true);
    expect(names.has('cot')).toBe(true);
    expect(names.has('世界背景')).toBe(true);
    expect(names.has('金庸文风')).toBe(true);

    const memoryEntry = plan.finalEntries.find(entry => entry.名称 === '记忆区');
    expect(memoryEntry?.启用).toBe(true);
    expect(memoryEntry?.插入位置).toMatchObject({ 类型: '指定深度', 角色: '系统', 深度: 999, 顺序: 0 });
    const diceEntry = plan.finalEntries.find(entry => entry.名称 === '战斗骰子');
    expect(diceEntry?.插入位置).toMatchObject({ 深度: 4, 顺序: 3 });
  });

  it('sync-worldbook-index 在条目缩减时拒绝覆盖，且 dry-run 绝不写盘', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuxia-wb-guard-'));
    const entriesDir = path.join(tmpDir, '世界书');
    const extraDir = path.join(tmpDir, '金庸群侠传1');
    fs.mkdirSync(entriesDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });

    for (const file of ['对话摘要指令.txt', '记忆区.txt', '输出提示词.txt', '战斗骰子.txt', 'cot.txt', '世界背景.yaml']) {
      fs.writeFileSync(path.join(entriesDir, file), 'placeholder', 'utf8');
    }
    fs.writeFileSync(path.join(extraDir, '金庸文风.yaml'), 'style', 'utf8');
    fs.writeFileSync(path.join(entriesDir, '自定义保留条目.txt'), 'custom', 'utf8');

    const indexPath = path.join(tmpDir, 'index.yaml');
    const initialYaml = [
      '条目:',
      '  - 名称: 已消失事件',
      '    uid: 100001',
      '    启用: false',
      '    激活策略:',
      '      类型: 蓝灯',
      '    插入位置:',
      '      类型: 角色定义之后',
      '      顺序: 100',
      '    激活概率: 100',
      '    递归:',
      '      不可被其他条目激活: false',
      '      不可激活其他条目: false',
      '    文件: 世界书\\已消失事件',
      '  - 名称: 自定义保留条目',
      '    uid: 100002',
      '    启用: true',
      '    激活策略:',
      '      类型: 蓝灯',
      '    插入位置:',
      '      类型: 角色定义之前',
      '      顺序: 9',
      '    激活概率: 100',
      '    递归:',
      '      不可被其他条目激活: false',
      '      不可激活其他条目: false',
      '    文件: 世界书\\自定义保留条目',
      '  - 名称: 另一缺失条目A',
      '    uid: 100003',
      '    启用: false',
      '    激活策略:',
      '      类型: 蓝灯',
      '    插入位置:',
      '      类型: 角色定义之后',
      '      顺序: 100',
      '    激活概率: 100',
      '    递归:',
      '      不可被其他条目激活: false',
      '      不可激活其他条目: false',
      '    文件: 世界书\\另一缺失条目A',
    ].join('\n');
    // 人为制造总条目数缩减（放入 12 条已消失旧条目）
    const extraMissing = Array.from({ length: 10 }, (_, idx) =>
      `  - 名称: 消失旧条目${idx}\n    uid: ${100010 + idx}\n    启用: false\n    激活策略:\n      类型: 蓝灯\n    插入位置:\n      类型: 角色定义之后\n      顺序: 100\n    激活概率: 100\n    递归:\n      不可被其他条目激活: false\n      不可激活其他条目: false\n    文件: 世界书\\消失旧条目${idx}`,
    ).join('\n');
    const fullInitial = `${initialYaml}\n${extraMissing}\n`;
    fs.writeFileSync(indexPath, fullInitial, 'utf8');

    try {
      const dryPlan = syncWorldbook({ worldBookDir: tmpDir, entriesDir, indexYamlPath: indexPath, dryRun: true });
      expect(dryPlan.finalEntries.some(e => e.名称 === '自定义保留条目')).toBe(true);
      expect(dryPlan.guardErrors.some(msg => msg.includes('防缩减保护拦截'))).toBe(true);
      expect(fs.readFileSync(indexPath, 'utf8')).toBe(fullInitial);

      expect(() =>
        syncWorldbook({ worldBookDir: tmpDir, entriesDir, indexYamlPath: indexPath, dryRun: false }),
      ).toThrow(/防缩减保护拦截/);
      expect(fs.readFileSync(indexPath, 'utf8')).toBe(fullInitial);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('build-sects-data 在旧 17 势力源试图覆盖现网 23 势力 sects.json 时拒绝写入', () => {
    const plan = planSectsBuild();
    expect(plan.existingCount).toBeGreaterThan(plan.nextCount);
    expect(plan.guardErrors.some(msg => msg.includes('防回退保护拦截'))).toBe(true);

    const beforeBytes = fs.readFileSync(plan.targetPath, 'utf8');
    expect(() => runBuildSectsData({ dryRun: false })).toThrow(/防回退保护拦截/);
    expect(fs.readFileSync(plan.targetPath, 'utf8')).toBe(beforeBytes);
  });
});
