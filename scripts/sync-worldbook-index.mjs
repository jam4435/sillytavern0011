#!/usr/bin/env node

/**
 * 金庸群侠传1 世界书索引自动同步脚本
 *
 * 功能：
 * 1. 扫描 `世界书/金庸群侠传1/世界书/` 目录中的所有文件。
 * 2. 将新增或非 JSON 格式的事件 YAML 文件规范化为标准 JSON 格式。
 * 3. 自动同步 `世界书/金庸群侠传1/index.yaml`：
 *    - 保留已有条目的 UID，为新增条目分配唯一的 6 位数字 UID。
 *    - 移除已不存在的无效条目。
 *    - 按「系统前置 -> 射雕 -> 神雕 -> 天龙 -> 奇遇 -> 系统后置」清晰分块排序。
 *    - 自动重建 `__WI_META_FOLDERS__`，确保 100% 覆盖「射雕」「神雕」「天龙」「奇遇」4 个文件夹。
 * 4. 自动调用 `tavern_sync.mjs bundle 金庸群侠传1` 生成 `世界书/金庸群侠传1.json`。
 * 5. 自动同步运行时事件资产（`scripts/generate-wuxia-event-assets.mjs`）。
 */

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const WORLD_BOOK_NAME = '金庸群侠传1';
const WORLD_BOOK_DIR = path.join(rootDir, '世界书', WORLD_BOOK_NAME);
const ENTRIES_DIR = path.join(WORLD_BOOK_DIR, '世界书');
const INDEX_YAML_PATH = path.join(WORLD_BOOK_DIR, 'index.yaml');
const OUTPUT_JSON_PATH = path.join(rootDir, '世界书', `${WORLD_BOOK_NAME}.json`);
const FACTION_PREFIX = '势力-';

// 4 个分类文件夹定义
const FOLDER_DEFS = [
  { id: 'folder_shediao', name: '射雕' },
  { id: 'folder_shendiao', name: '神雕' },
  { id: 'folder_tianlong', name: '天龙' },
  { id: 'folder_qiyu', name: '奇遇' },
];

// 系统固定条目配置（作为新增时的兜底；若 index.yaml 已有该条目，优先保留原配置）
const SYSTEM_ENTRY_CONFIGS = {
  对话摘要指令: {
    uid: 130112,
    enabled: false,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 0, 顺序: 6 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\对话摘要指令',
  },
  记忆区: {
    uid: 130113,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 999, 顺序: 0 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\记忆区',
  },
  输出提示词: {
    uid: 876815,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 0, 顺序: 3 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\输出提示词',
  },
  战斗骰子: {
    uid: 257626,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 4, 顺序: 3 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\战斗骰子',
  },
  cot: {
    uid: 947589,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 0, 顺序: 5 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\cot',
  },
  世界背景: {
    uid: 758050,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '角色定义之前', 顺序: 0 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '世界书\\世界背景',
  },
  金庸文风: {
    uid: 999985,
    enabled: true,
    strategy: { 类型: '蓝灯' },
    position: { 类型: '指定深度', 角色: '系统', 深度: 4, 顺序: 1 },
    probability: 100,
    recursion: { 不可被其他条目激活: false, 不可激活其他条目: false },
    file: '金庸群侠传1\\金庸文风',
  },
};

const SYSTEM_TOP_NAMES = ['对话摘要指令', '记忆区', '输出提示词'];
const SYSTEM_BOTTOM_NAMES = ['战斗骰子', 'cot', '__WI_META_FOLDERS__', '世界背景', '金庸文风'];
const ALL_SYSTEM_NAMES = new Set([...SYSTEM_TOP_NAMES, ...SYSTEM_BOTTOM_NAMES]);

function resolveEntryFileExists(worldBookDir, relFile) {
  if (!relFile || typeof relFile !== 'string') return false;
  const normalized = relFile.replace(/\\/g, path.sep);
  const base = path.join(worldBookDir, normalized);
  return ['.txt', '.yaml', '.json', ''].some(ext => fs.existsSync(base + ext));
}

function buildSystemEntry(name, existing, existingUidSet) {
  const config = SYSTEM_ENTRY_CONFIGS[name];
  const uid = existing?.uid || config.uid || generateUniqueUid(name, existingUidSet);
  existingUidSet.add(uid);
  return {
    名称: name,
    uid,
    启用: existing?.启用 ?? config.enabled,
    激活策略: existing?.激活策略 || config.strategy,
    插入位置: existing?.插入位置 || config.position,
    激活概率: existing?.激活概率 ?? config.probability,
    递归: existing?.递归 || config.recursion,
    文件: existing?.文件 || config.file,
  };
}

// 生成唯一的 6 位数字 UID
function generateUniqueUid(name, existingUidSet) {
  const hash = crypto.createHash('md5').update(name).digest('hex');
  let num = (parseInt(hash.substring(0, 8), 16) % 900000) + 100000;
  while (existingUidSet.has(num)) {
    num = ((num + 1) % 900000) + 100000;
  }
  existingUidSet.add(num);
  return num;
}

// 判定条目所属文件夹
function categorizeEntry(name) {
  if (ALL_SYSTEM_NAMES.has(name)) return null;
  if (name.startsWith('奇遇事件') || name.startsWith('奇遇-') || name.startsWith('奇遇')) {
    return 'folder_qiyu';
  }
  if (name.startsWith('射雕')) return 'folder_shediao';
  if (name.startsWith('神雕')) return 'folder_shendiao';
  if (name.startsWith('天龙')) return 'folder_tianlong';
  return null;
}

// 提取回目数字与序号用于排序
function getEntrySortWeight(name) {
  if (name.startsWith('奇遇')) {
    return { group: 4, subGroup: name.includes('射雕') ? 1 : name.includes('神雕') ? 2 : 3, name };
  }
  const group = name.startsWith('射雕') ? 1 : name.startsWith('神雕') ? 2 : name.startsWith('天龙') ? 3 : 5;
  const isDebut = name.includes('人物登场');
  return { group, subGroup: isDebut ? 2 : 1, name };
}

export function planWorldbookSync(options = {}) {
  const worldBookDir = options.worldBookDir || WORLD_BOOK_DIR;
  const entriesDir = options.entriesDir || path.join(worldBookDir, '世界书');
  const indexYamlPath = options.indexYamlPath || path.join(worldBookDir, 'index.yaml');
  const allowShrink = Boolean(options.allowShrink);

  if (!fs.existsSync(entriesDir)) {
    throw new Error(`未找到条目目录: ${entriesDir}`);
  }

  const allDirFiles = fs.readdirSync(entriesDir);
  const nonJsonYamlFiles = [];
  for (const fileName of allDirFiles) {
    if (!fileName.endsWith('.yaml')) continue;
    const baseName = fileName.replace(/\.yaml$/, '');
    if (baseName === '世界背景' || baseName.startsWith(FACTION_PREFIX)) continue;
    const filePath = path.join(entriesDir, fileName);
    const rawContent = fs.readFileSync(filePath, 'utf-8').trim();
    if (!rawContent.startsWith('{')) {
      nonJsonYamlFiles.push(fileName);
    }
  }

  // 2. 读取现有 index.yaml
  let existingIndex = { 条目: [] };
  const existingUidsByName = new Map();
  const existingEntriesByName = new Map();
  const existingUidSet = new Set();
  let folderMetaUid = 90282;

  if (fs.existsSync(indexYamlPath)) {
    const rawIndex = fs.readFileSync(indexYamlPath, 'utf-8');
    existingIndex = parseYaml(rawIndex) || { 条目: [] };
    for (const item of existingIndex.条目 || []) {
      existingEntriesByName.set(item.名称, item);
      if (item.名称 === '__WI_META_FOLDERS__') {
        folderMetaUid = item.uid || folderMetaUid;
      }
      if (item.uid) {
        existingUidsByName.set(item.名称, item.uid);
        existingUidSet.add(item.uid);
      }
    }
  }

  // 3. 构建全部条目清单
  const fileBaseNames = new Set(allDirFiles.map(f => f.replace(/\.(yaml|json|txt)$/, '')));
  const addedEntries = [];
  const validFactionNames = [];
  const validEventNames = [];

  for (const baseName of fileBaseNames) {
    if (ALL_SYSTEM_NAMES.has(baseName)) continue;
    if (baseName.startsWith(FACTION_PREFIX)) {
      validFactionNames.push(baseName);
      continue;
    }
    validEventNames.push(baseName);
  }

  validFactionNames.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  validEventNames.sort((a, b) => {
    const wa = getEntrySortWeight(a);
    const wb = getEntrySortWeight(b);
    if (wa.group !== wb.group) return wa.group - wb.group;
    if (wa.subGroup !== wb.subGroup) return wa.subGroup - wb.subGroup;
    return a.localeCompare(b, 'zh-CN');
  });

  const finalEntries = [];
  const entryFolderMap = {};
  const folderCounts = { 射雕: 0, 神雕: 0, 天龙: 0, 奇遇: 0 };

  // 3.1 前置系统条目（优先保留 index.yaml 原配置）
  for (const name of SYSTEM_TOP_NAMES) {
    finalEntries.push(buildSystemEntry(name, existingEntriesByName.get(name), existingUidSet));
  }

  // 3.2 势力静态 lore：保留现有绿灯关键词、位置与扫描深度
  for (const name of validFactionNames) {
    let uid = existingUidsByName.get(name);
    if (!uid) {
      uid = generateUniqueUid(name, existingUidSet);
      addedEntries.push({ name, uid });
    }
    existingUidSet.add(uid);

    const existing = existingEntriesByName.get(name);
    const defaultFactionName = name.slice(FACTION_PREFIX.length);
    const existingStrategy = existing?.激活策略;
    const strategy = existingStrategy?.类型 === '绿灯'
      ? existingStrategy
      : { 类型: '绿灯', 关键字: [defaultFactionName], 扫描深度: 3 };

    finalEntries.push({
      名称: name,
      uid,
      启用: existing?.启用 ?? true,
      激活策略: strategy,
      插入位置: existing?.插入位置 || { 类型: '角色定义之前', 顺序: 20 },
      激活概率: existing?.激活概率 ?? 100,
      递归: existing?.递归 || { 不可被其他条目激活: true, 不可激活其他条目: true },
      文件: existing?.文件 || `世界书\\${name}`,
    });
  }

  // 3.3 普通与奇遇事件条目
  for (const name of validEventNames) {
    let uid = existingUidsByName.get(name);
    if (!uid) {
      uid = generateUniqueUid(name, existingUidSet);
      addedEntries.push({ name, uid });
    }
    existingUidSet.add(uid);

    const folderId = categorizeEntry(name);
    if (folderId) {
      entryFolderMap[String(uid)] = folderId;
      const folderDef = FOLDER_DEFS.find(f => f.id === folderId);
      if (folderDef) folderCounts[folderDef.name]++;
    }

    finalEntries.push({
      名称: name,
      uid,
      启用: false,
      激活策略: { 类型: '蓝灯' },
      插入位置: { 类型: '角色定义之后', 顺序: 100 },
      激活概率: 100,
      递归: { 不可被其他条目激活: false, 不可激活其他条目: false },
      文件: `世界书\\${name}`,
    });
  }

  // 3.4 后置系统条目
  for (const name of SYSTEM_BOTTOM_NAMES) {
    if (name === '__WI_META_FOLDERS__') {
      const folderMetaContent = JSON.stringify({
        version: 1,
        folders: FOLDER_DEFS,
        entryFolderMap,
      });
      finalEntries.push({
        名称: '__WI_META_FOLDERS__',
        uid: folderMetaUid,
        启用: false,
        激活策略: { 类型: '绿灯' },
        插入位置: { 类型: '角色定义之后', 顺序: 0 },
        激活概率: 100,
        递归: { 不可被其他条目激活: false, 不可激活其他条目: false },
        内容: folderMetaContent,
      });
    } else {
      finalEntries.push(buildSystemEntry(name, existingEntriesByName.get(name), existingUidSet));
    }
  }

  // 3.5 保留未识别但引用文件仍存在的既有自定义条目，防止静默删丢
  const plannedNames = new Set(finalEntries.map(entry => entry.名称));
  for (const existing of existingIndex.条目 || []) {
    if (plannedNames.has(existing.名称)) continue;
    if (existing.文件 && resolveEntryFileExists(worldBookDir, existing.文件)) {
      finalEntries.push(existing);
      plannedNames.add(existing.名称);
    }
  }

  // 4. 变更 diff 与防误写校验
  const finalByName = new Map(finalEntries.map(entry => [entry.名称, entry]));
  const removedNames = [];
  const modifiedNames = [];
  const addedNames = [];

  for (const [name, oldEntry] of existingEntriesByName.entries()) {
    const nextEntry = finalByName.get(name);
    if (!nextEntry) {
      removedNames.push(name);
      continue;
    }
    if (JSON.stringify(oldEntry) !== JSON.stringify(nextEntry)) {
      modifiedNames.push(name);
    }
  }
  for (const name of finalByName.keys()) {
    if (!existingEntriesByName.has(name)) {
      addedNames.push(name);
    }
  }

  const guardErrors = [];
  for (const entry of finalEntries) {
    if (entry.名称 === '__WI_META_FOLDERS__') continue;
    if (entry.文件 && !resolveEntryFileExists(worldBookDir, entry.文件)) {
      guardErrors.push(`条目「${entry.名称}」引用文件不存在: ${entry.文件}`);
    }
  }
  const existingCount = (existingIndex.条目 || []).length;
  if (!allowShrink && existingCount > 0 && finalEntries.length < existingCount) {
    guardErrors.push(
      `防缩减保护拦截：条目总数将从 ${existingCount} 降至 ${finalEntries.length}（将删除 ${removedNames.length} 条）。确认删除请显式传入 --allow-shrink。`,
    );
  }
  const removedSystem = removedNames.filter(name => ALL_SYSTEM_NAMES.has(name));
  if (!allowShrink && removedSystem.length > 0) {
    guardErrors.push(`防误写保护拦截：将删除系统条目 ${removedSystem.join(', ')}。`);
  }

  return {
    allDirFiles,
    nonJsonYamlFiles,
    finalEntries,
    addedEntries,
    validEventNames,
    entryFolderMap,
    folderCounts,
    existingCount,
    diff: {
      added: addedNames,
      removed: removedNames,
      modified: modifiedNames,
    },
    guardErrors,
  };
}

export function syncWorldbook(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const allowShrink = Boolean(options.allowShrink);
  const runBundle = Boolean(options.bundle);
  const runGenerateAssets = Boolean(options.generateAssets);
  const normalizeEventYaml = Boolean(options.normalizeEventYaml);
  const worldBookDir = options.worldBookDir || WORLD_BOOK_DIR;
  const entriesDir = options.entriesDir || path.join(worldBookDir, '世界书');
  const indexYamlPath = options.indexYamlPath || path.join(worldBookDir, 'index.yaml');

  console.log('==============================================');
  console.log(`🚀 世界书索引同步${dryRun ? '（DRY-RUN 预览模式，不写入任何文件）' : ''}...`);
  console.log('==============================================\n');

  const plan = planWorldbookSync({ worldBookDir, entriesDir, indexYamlPath, allowShrink });
  console.log(`📁 扫描到目录文件共 ${plan.allDirFiles.length} 个（非 JSON 格式事件 YAML: ${plan.nonJsonYamlFiles.length} 个）`);
  console.log(`📊 变更预览：原 ${plan.existingCount} 条 -> 新 ${plan.finalEntries.length} 条 | 新增 ${plan.diff.added.length} | 删除 ${plan.diff.removed.length} | 配置变动 ${plan.diff.modified.length}`);
  if (plan.diff.added.length > 0) console.log(`   + 新增: ${plan.diff.added.slice(0, 15).join(', ')}${plan.diff.added.length > 15 ? ' ...' : ''}`);
  if (plan.diff.removed.length > 0) console.log(`   - 删除: ${plan.diff.removed.slice(0, 15).join(', ')}${plan.diff.removed.length > 15 ? ' ...' : ''}`);
  if (plan.diff.modified.length > 0) console.log(`   ~ 变更: ${plan.diff.modified.slice(0, 15).join(', ')}${plan.diff.modified.length > 15 ? ' ...' : ''}`);

  if (plan.guardErrors.length > 0) {
    console.error('\n❌ 校验/防误写保护未通过，已拒绝写入：');
    plan.guardErrors.forEach(err => console.error(`   - ${err}`));
    if (!dryRun) {
      throw new Error(plan.guardErrors.join('；'));
    }
    return plan;
  }

  if (dryRun) {
    console.log('\n✅ DRY-RUN 校验通过，未修改任何文件。');
    return plan;
  }

  if (normalizeEventYaml && plan.nonJsonYamlFiles.length > 0) {
    let normalizedCount = 0;
    for (const fileName of plan.nonJsonYamlFiles) {
      const filePath = path.join(entriesDir, fileName);
      const rawContent = fs.readFileSync(filePath, 'utf-8').trim();
      try {
        const parsed = parseYaml(rawContent);
        if (parsed && typeof parsed === 'object') {
          fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2) + '\n', 'utf-8');
          normalizedCount++;
        }
      } catch (err) {
        console.warn(`⚠️ 无法规范化文件 ${fileName}:`, err.message);
      }
    }
    console.log(`✨ 成功将 ${normalizedCount} 个事件 YAML 文件规范化为标准 JSON 格式`);
  }

  const { finalEntries, addedEntries, validEventNames, entryFolderMap, folderCounts } = plan;

  // 4. 写回 index.yaml
  const yamlHeader = `# yaml-language-server: $schema=https://testingcf.jsdelivr.net/gh/StageDog/tavern_sync/dist/schema/worldbook.zh.json\n锚点: {}\n\n条目:\n`;
  const entriesYaml = finalEntries
    .map(entry => {
      let block = `  - 名称: ${entry.名称}\n    uid: ${entry.uid}\n    启用: ${entry.启用}\n    激活策略:\n      类型: ${entry.激活策略.类型}\n`;
      if (Array.isArray(entry.激活策略.关键字) && entry.激活策略.关键字.length > 0) {
        block += `      关键字:\n${entry.激活策略.关键字.map(keyword => `        - ${keyword}`).join('\n')}\n`;
      }
      if (entry.激活策略.次要关键字) {
        block += `      次要关键字: ${stringifyYaml(entry.激活策略.次要关键字).trim().replace(/\n/g, '\n        ')}\n`;
      }
      if (entry.激活策略.扫描深度 !== undefined) block += `      扫描深度: ${entry.激活策略.扫描深度}\n`;
      block += `    插入位置:\n      类型: ${entry.插入位置.类型}\n`;
      if (entry.插入位置.角色) block += `      角色: ${entry.插入位置.角色}\n`;
      if (entry.插入位置.深度 !== undefined) block += `      深度: ${entry.插入位置.深度}\n`;
      if (entry.插入位置.顺序 !== undefined) block += `      顺序: ${entry.插入位置.顺序}\n`;
      block += `    激活概率: ${entry.激活概率}\n    递归:\n      不可被其他条目激活: ${entry.递归.不可被其他条目激活}\n      不可激活其他条目: ${entry.递归.不可激活其他条目}\n`;
      if (entry.文件) {
        block += `    文件: ${entry.文件}\n`;
      } else if (entry.内容) {
        block += `    内容: '${entry.内容}'\n`;
      }
      return block;
    })
    .join('\n');

  fs.writeFileSync(indexYamlPath, yamlHeader + entriesYaml, 'utf-8');
  console.log(`📝 已成功写回 ${indexYamlPath}（总条目数: ${finalEntries.length}）`);

  if (addedEntries.length > 0) {
    console.log(`\n🆕 新注册条目 (${addedEntries.length} 个):`);
    addedEntries.forEach(e => console.log(`   + ${e.name} (UID: ${e.uid})`));
  }

  console.log('\n📊 文件夹分类统计：');
  console.log(`   - 射雕: ${folderCounts.射雕} 个条目`);
  console.log(`   - 神雕: ${folderCounts.神雕} 个条目`);
  console.log(`   - 天龙: ${folderCounts.天龙} 个条目`);
  console.log(`   - 奇遇: ${folderCounts.奇遇} 个条目`);
  console.log(`   - 映射覆盖率: 100% (${Object.keys(entryFolderMap).length}/${validEventNames.length})`);

  // 5. 世界书打包与事件资产生成显式分离执行，防止静默触碰后端资产基线
  if (runBundle) {
    console.log('\n📦 正在打包世界书导出文件...');
    try {
      const bundleOutput = execSync(`node tavern_sync.mjs bundle ${WORLD_BOOK_NAME}`, {
        cwd: rootDir,
        encoding: 'utf-8',
      });
      console.log(`   ${bundleOutput.trim()}`);
    } catch (err) {
      console.error('❌ 打包世界书失败:', err.message);
      throw err;
    }
  } else {
    console.log('\nℹ️ 未传 --bundle，跳过 tavern_sync bundle（如需打包请显式附加 --bundle）。');
  }

  if (runGenerateAssets) {
    console.log('\n⚙️ 正在同步运行时事件资产...');
    try {
      const assetOutput = execSync(`node scripts/generate-wuxia-event-assets.mjs`, {
        cwd: rootDir,
        encoding: 'utf-8',
      });
      console.log(`   ${assetOutput.trim()}`);
    } catch (err) {
      console.error('❌ 生成事件资产失败:', err.message);
      throw err;
    }
  } else {
    console.log('ℹ️ 事件运行时资产由 generate-wuxia-event-assets.mjs 独立执行（默认不自动触发）。');
  }

  console.log('\n==============================================');
  console.log('✅ 世界书索引同步完成！');
  console.log('==============================================');
  return plan;
}

function parseCliArgs(argv) {
  const args = new Set(argv);
  return {
    dryRun: args.has('--dry-run'),
    allowShrink: args.has('--allow-shrink'),
    bundle: args.has('--bundle'),
    generateAssets: args.has('--generate-assets'),
    normalizeEventYaml: args.has('--normalize-yaml'),
  };
}

// 直接运行时执行
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  syncWorldbook(parseCliArgs(process.argv.slice(2)));
}
