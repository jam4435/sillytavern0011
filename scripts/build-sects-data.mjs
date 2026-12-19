import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_SOURCE_PATH = path.resolve('plans/武侠角色功法审计/门派功法谱系.json');
const DEFAULT_TARGET_PATH = path.resolve('src/武侠/data/sects.json');

// 17 大势力世界观配置（四大子类、驻地地点、入门门槛、代表掌舵人）
const FACTION_METAS = {
  全真教: {
    体系类型: '宗门',
    主峰驻地: '大宋/终南山/重阳宫',
    掌舵人: ['马钰', '丘处机'],
    入门门槛: { 最低境界: '无', 属性要求: { 悟性: 8, 根骨: 6 } },
    特色描述: '玄门正宗，以吐纳筑基、全真剑掌与先天纯阳内劲见长。',
  },
  古墓派: {
    体系类型: '宗门',
    主峰驻地: '大宋/终南山/活死人墓',
    掌舵人: ['小龙女', '林朝英'],
    入门门槛: { 最低境界: '无', 属性要求: { 机敏: 8, 洞察: 6 } },
    特色描述: '古墓幽居，轻灵飘忽，克制全真剑掌，兼修玉女心经与天罗地网势。',
  },
  少林派: {
    体系类型: '宗门',
    主峰驻地: '大宋/少室山/少林寺',
    掌舵人: ['玄慈', '玄苦'],
    入门门槛: { 最低境界: '无', 属性要求: { 根骨: 8, 臂力: 6 } },
    特色描述: '天下武功出少林，禅武合一，七十二绝技浩瀚渊深，外练金刚体魄，内聚慈悲真气。',
  },
  逍遥派: {
    体系类型: '宗门',
    主峰驻地: '西域/天山/灵鹫宫',
    掌舵人: ['无崖子', '天山童姥', '李秋水'],
    入门门槛: { 最低境界: '三流-初期', 属性要求: { 悟性: 12, 风姿: 10 } },
    特色描述: '乘天地之正，御六气之辩，武学奇绝空灵，兼含医卜星相，非风姿悟性超凡者不得入。',
  },
  星宿派: {
    体系类型: '宗门',
    主峰驻地: '西域/星宿海/星宿宫',
    掌舵人: ['丁春秋'],
    入门门槛: { 最低境界: '无', 属性要求: { 机敏: 7, 洞察: 6 } },
    特色描述: '西域星宿海旁，化功大法阴毒霸道，以毒入武，阿谀称颂，门规残酷。',
  },
  '藏传密宗·金轮一脉': {
    体系类型: '宗门',
    主峰驻地: '蒙古/和林/和林城',
    掌舵人: ['金轮法王'],
    入门门槛: { 最低境界: '无', 属性要求: { 根骨: 8, 臂力: 8 } },
    特色描述: '蒙古尊崇之雪域金刚秘传，五轮飞掷，龙象般若功力道千钧。',
  },
  '吐蕃密宗·大轮寺一脉': {
    体系类型: '宗门',
    主峰驻地: '吐蕃/拉萨/大轮寺',
    掌舵人: ['鸠摩智'],
    入门门槛: { 最低境界: '无', 属性要求: { 悟性: 9, 根骨: 7 } },
    特色描述: '雪域高原佛国圣刹，火焰刀纯熟凌厉，内力精深，讲究佛法与神通并进。',
  },
  丐帮: {
    体系类型: '帮会',
    主峰驻地: '大宋/洞庭湖/君山',
    掌舵人: ['洪七公', '黄蓉', '鲁有脚'],
    入门门槛: { 最低境界: '无', 属性要求: { 臂力: 7, 根骨: 6 } },
    特色描述: '天下第一大帮，四海为家，以忠义豪迈立帮，降龙十八掌与打狗棒法威震武林。',
  },
  铁掌帮: {
    体系类型: '帮会',
    主峰驻地: '大宋/潭州/铁掌山',
    掌舵人: ['裘千仞'],
    入门门槛: { 最低境界: '无', 属性要求: { 臂力: 8, 根骨: 7 } },
    特色描述: '湘西第一大帮，铁掌水上漂冠绝江湖，铁掌刚猛沉雄，水上轻功冠绝一时。',
  },
  桃花岛: {
    体系类型: '世家',
    主峰驻地: '海外/桃花岛/桃花岛腹地',
    掌舵人: ['黄药师'],
    入门门槛: { 最低境界: '无', 属性要求: { 悟性: 10, 机敏: 8 } },
    特色描述: '东海孤岛，碧海潮生，五行八卦与奇门遁甲融于剑掌，行事乖张不拘常理。',
  },
  大理段氏与一灯门下: {
    体系类型: '世家',
    主峰驻地: '大理/点苍山/天龙寺',
    掌舵人: ['一灯大师', '段正淳'],
    入门门槛: { 最低境界: '无', 属性要求: { 悟性: 8, 洞察: 7 } },
    特色描述: '南疆皇室与天龙高僧世传，一阳指王道精纯，纯阳刚正，既克邪魅亦善疗沉疴。',
  },
  白驼山庄: {
    体系类型: '世家',
    主峰驻地: '西域/白驼山/庄院',
    掌舵人: ['欧阳锋', '欧阳克'],
    入门门槛: { 最低境界: '无', 属性要求: { 根骨: 8, 臂力: 7 } },
    特色描述: '西域昆仑绝胜之所，以驭蛇奇毒与蛤蟆功名震大漠，家臣门客众多。',
  },
  姑苏慕容氏: {
    体系类型: '世家',
    主峰驻地: '大宋/太湖/燕子坞',
    掌舵人: ['慕容复', '慕容博'],
    入门门槛: { 最低境界: '无', 属性要求: { 机敏: 8, 悟性: 8 } },
    特色描述: '大燕皇族后裔，以彼之道还施彼身，还施水阁包罗天下武学，图谋光复大燕。',
  },
  绝情谷公孙家传: {
    体系类型: '世家',
    主峰驻地: '大宋/绝情谷/绝情谷内',
    掌舵人: ['公孙止', '公孙绿萼'],
    入门门槛: { 最低境界: '无', 属性要求: { 机敏: 7, 洞察: 7 } },
    特色描述: '深山幽谷隐世桃源，以阴阳倒乱刃法与闭穴绝技称雄，情花毒刺令人闻之色变。',
  },
  万兽山庄: {
    体系类型: '世家',
    主峰驻地: '大宋/晋南/万兽山庄',
    掌舵人: ['史伯威', '史叔刚'],
    入门门槛: { 最低境界: '无', 属性要求: { 根骨: 7, 臂力: 7 } },
    特色描述: '晋阳史氏五雄，各控虎豹狮象灵猿，战阵群击凶猛霸道，人兽配合神乎其神。',
  },
  江南七怪: {
    体系类型: '世家',
    主峰驻地: '大宋/嘉兴府/南湖',
    掌舵人: ['柯镇恶', '朱聪'],
    入门门槛: { 最低境界: '无', 属性要求: { 根骨: 6, 机敏: 6 } },
    特色描述: '江南市井七侠，虽非顶尖豪门，但重诺守信、生死不渝，各门奇招杂学实战见长。',
  },
  蒙古军旅武学: {
    体系类型: '行伍',
    主峰驻地: '蒙古/克烈部/铁木真营地',
    掌舵人: ['铁木真', '哲别', '忽必烈'],
    入门门槛: { 最低境界: '无', 属性要求: { 臂力: 8, 根骨: 7 } },
    特色描述: '草原铁骑横扫欧亚，重弓射雕、战阵合围，铁血杀伐，以战功晋升军阶。',
  },
};

export function planSectsBuild(options = {}) {
  const sourcePath = path.resolve(options.sourcePath || DEFAULT_SOURCE_PATH);
  const targetPath = path.resolve(options.targetPath || DEFAULT_TARGET_PATH);
  const allowShrink = Boolean(options.allowShrink);
  const raw = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));

  // 构造 sects.json
  const sects = (raw.门派列表 || []).map(m => {
    const meta = FACTION_METAS[m.门派] || {
      体系类型: m.体系类型 === '军旅' ? '行伍' : m.体系类型 === '帮会' ? '帮会' : m.体系类型.includes('家传') || m.体系类型.includes('庄门') ? '世家' : '宗门',
      主峰驻地: '大宋/终南山/重阳宫',
      掌舵人: m.人物映射边界.filter(p => p.关系类型.includes('掌') || p.关系类型.includes('主') || p.关系类型.includes('尊')).map(p => p.角色).slice(0, 3),
      入门门槛: { 最低境界: '无', 属性要求: {} },
      特色描述: m.设计定位,
    };

    const martialNodes = m.传承节点.map(n => ({
      节点ID: n.节点ID,
      功法: n.功法,
      传承层级: n.传承层级,
      分支: n.分支,
      是否共通: Boolean(n.是否共通),
      前置节点: (n.前置节点 || []).map(p => ({
        节点ID: p.节点ID,
        最低掌握程度: p.最低掌握程度,
        关系: p.关系,
      })),
      学习限制: {
        最低传承资格: n.学习限制?.最低传承资格 || '门内通传',
        最低境界: n.学习限制?.最低境界 || '无',
        属性门槛: n.学习限制?.属性门槛 || {},
        特别条件: n.学习限制?.特别条件 || [],
      },
    }));

    return {
      门派ID: m.门派ID,
      门派名称: m.门派,
      门派别名: m.门派别名 || [],
      体系类型: meta.体系类型,
      主峰驻地: meta.主峰驻地,
      掌舵人: meta.掌舵人,
      设计定位: m.设计定位,
      特色描述: meta.特色描述,
      入门门槛: meta.入门门槛,
      人物映射边界: m.人物映射边界.map(p => ({
        角色: p.角色,
        关系类型: p.关系类型,
        最高可分配层级: p.最高可分配层级,
      })),
      武学传承树: martialNodes,
    };
  });

  const output = {
    version: 1,
    totalSects: sects.length,
    sects,
  };

  let existingSects = [];
  if (fs.existsSync(targetPath)) {
    const existing = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    existingSects = Array.isArray(existing?.sects) ? existing.sects : [];
  }

  const existingNames = new Set(existingSects.map(item => item.门派名称));
  const nextNames = new Set(sects.map(item => item.门派名称));
  const addedSects = [...nextNames].filter(name => !existingNames.has(name));
  const removedSects = [...existingNames].filter(name => !nextNames.has(name));
  const existingNodeCount = existingSects.reduce((sum, item) => sum + (item.武学传承树?.length || 0), 0);
  const nextNodeCount = sects.reduce((sum, item) => sum + (item.武学传承树?.length || 0), 0);

  const guardErrors = [];
  if (!allowShrink && existingSects.length > 0 && sects.length < existingSects.length) {
    guardErrors.push(
      `防回退保护拦截：目标 sects.json 现有 ${existingSects.length} 个势力（${existingNodeCount} 节点），源快照仅有 ${sects.length} 个势力（${nextNodeCount} 节点），将丢失 ${removedSects.length} 个势力（${removedSects.join('、')}）。请先更新源数据，或显式传入 --allow-shrink。`,
    );
  } else if (!allowShrink && removedSects.length > 0) {
    guardErrors.push(`防回退保护拦截：将删除现有势力 ${removedSects.join('、')}。确认请显式传入 --allow-shrink。`);
  }

  return {
    sourcePath,
    targetPath,
    output,
    existingCount: existingSects.length,
    existingNodeCount,
    nextCount: sects.length,
    nextNodeCount,
    diff: { addedSects, removedSects },
    guardErrors,
  };
}

export function runBuildSectsData(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const plan = planSectsBuild(options);
  console.log(
    `📊 sects.json 预览${dryRun ? '（DRY-RUN）' : ''}：原 ${plan.existingCount} 势力/${plan.existingNodeCount} 节点 -> 新 ${plan.nextCount} 势力/${plan.nextNodeCount} 节点 | 新增 ${plan.diff.addedSects.length} | 删除 ${plan.diff.removedSects.length}`,
  );
  if (plan.guardErrors.length > 0) {
    console.error('❌ 防回退保护未通过，已拒绝覆盖 sects.json：');
    plan.guardErrors.forEach(err => console.error(`   - ${err}`));
    if (!dryRun) {
      throw new Error(plan.guardErrors.join('；'));
    }
    return plan;
  }
  if (dryRun) {
    console.log('✅ DRY-RUN 校验通过，未写入文件。');
    return plan;
  }
  fs.writeFileSync(plan.targetPath, JSON.stringify(plan.output, null, 2), 'utf8');
  console.log(`成功生成 sects.json，包含 ${plan.nextCount} 个势力与全部武学节点！输出至: ${plan.targetPath}`);
  return plan;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = new Set(process.argv.slice(2));
  runBuildSectsData({
    dryRun: args.has('--dry-run'),
    allowShrink: args.has('--allow-shrink'),
  });
}
