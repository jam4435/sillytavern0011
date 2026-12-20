import { normalizePlayerRewards } from '../../src/事件脚本/era-encounter-rewards.js';
import { REALMS } from '../../src/事件脚本/era-event-schema.js';

// 发布入口只接受新版。旧分片的转换由运行时负责，不允许生成时把玩家差分混入 NPC 检查点。
export function validateEncounterSource(key, data, skills) {
  const fail = message => { throw new Error(`${key}: ${message}`); };
  for (const op of ['insert', 'update', 'delete']) {
    if (Object.hasOwn(data[op] ?? {}, 'user数据')) fail(`${op}.user数据 请迁移至玩家奖励`);
  }
  if (!Object.hasOwn(data, '玩家奖励')) fail('缺少玩家奖励，明确无奖励时填写 {}');
  try {
    normalizePlayerRewards(data, skills);
  } catch (error) {
    fail(error.message);
  }
  function visit(condition) {
    for (const op of ['全部', '任一']) condition?.[op]?.forEach(visit);
    const path = condition?.变量;
    if (path === undefined) return;
    if (/^user数据\.初始属性\.(臂力|机敏|根骨|悟性|洞察|福缘)$/u.test(path)) return;
    if (/^user数据\.包裹\.[^.]+$/u.test(path) || /^角色数据\.[^.]+\.好感$/u.test(path)) return;
    if (path === 'user数据.境界.大境界') {
      if (!REALMS.includes(condition.大于等于)) {
        fail('大境界须使用大于等于和合法阶位');
      }
      return;
    }
    const skill = /^user数据\.功法\.([^.]+)\.掌握程度$/u.exec(path)?.[1];
    if (!skill || !skills.has(skill)) fail(`未知奇遇条件路径或功法 ${path}`);
  }
  visit(data.触发条件);
}
