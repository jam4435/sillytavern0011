import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const promptPath = resolve(process.cwd(), '世界书/金庸群侠传1/世界书/输出提示词.txt');
const promptSource = readFileSync(promptPath, 'utf8');
const worldHistoryPromptPath = resolve(process.cwd(), '世界书/金庸群侠传1/世界书/战斗骰子.txt');
const worldHistoryPromptSource = readFileSync(worldHistoryPromptPath, 'utf8');
const cotPromptPath = resolve(process.cwd(), '世界书/金庸群侠传1/世界书/cot.txt');
const cotPromptSource = readFileSync(cotPromptPath, 'utf8');
const variableGuidancePath = resolve(process.cwd(), 'src/武侠/prompts/变量指导.txt');
const variableGuidanceSource = readFileSync(variableGuidancePath, 'utf8');
const variableTemplatePath = resolve(process.cwd(), 'src/武侠/prompts/变量模板.txt');
const variableTemplateSource = readFileSync(variableTemplatePath, 'utf8');
const memoryPromptPath = resolve(process.cwd(), '世界书/金庸群侠传1/世界书/记忆区.txt');
const memoryPromptSource = readFileSync(memoryPromptPath, 'utf8');
const worldBackgroundPath = resolve(process.cwd(), '世界书/金庸群侠传1/世界书/世界背景.yaml');
const worldBackgroundSource = readFileSync(worldBackgroundPath, 'utf8');

type PromptSerializer = (value: unknown) => string;
type PromptRenderer = (
  variables: Record<string, unknown>,
  getvar: (path: string, options?: Record<string, unknown>) => unknown,
) => string;

function loadPromptSerializer(): PromptSerializer {
  const serializerSource = promptSource.match(/\/\/ PROMPT_SERIALIZER_START([\s\S]*?)\/\/ PROMPT_SERIALIZER_END/)?.[1];

  if (!serializerSource) {
    throw new Error('输出提示词缺少可测试的严格 JSON 序列化代码块');
  }

  return new Function(`${serializerSource}\nreturn toStrictJson;`)() as PromptSerializer;
}

function compilePromptRenderer(source = promptSource): PromptRenderer {
  const ejsBlock = /<%([\s\S]*?)%>/g;
  let cursor = 0;
  let body = "let __output = '';\n";

  for (const match of source.matchAll(ejsBlock)) {
    body += `__output += ${JSON.stringify(source.slice(cursor, match.index))};\n`;
    let code = match[1];
    if (code.trimEnd().endsWith('-')) {
      code = code.trimEnd().slice(0, -1);
    }
    if (code.startsWith('-')) {
      body += `__output += String((${code.slice(1).trim()}) ?? '');\n`;
    } else {
      body += `${code}\n`;
    }
    cursor = (match.index || 0) + match[0].length;
  }

  body += `__output += ${JSON.stringify(source.slice(cursor))};\nreturn __output;`;
  return new Function('variables', 'getvar', body) as PromptRenderer;
}

describe('武侠输出提示词契约', () => {
  it('正文模型状态数据统一包裹在<系统信息>中', () => {
    const render = compilePromptRenderer();
    const output = render({
      stat_data: {
        世界信息: { 时间: { 年: 1200, 月: 1, 日: 2, 时: 3, 分: 4 } },
        user数据: { 所在位置: '大理/无量山/山脚废农舍/屋内' },
        角色数据: {},
      },
    }, () => undefined).trim();
    expect(output.startsWith('<系统信息>')).toBe(true);
    expect(output.endsWith('</系统信息>')).toBe(true);
    expect(output.match(/<系统信息>/g)).toHaveLength(1);
    expect(output.match(/<\/系统信息>/g)).toHaveLength(1);
    expect(output).toContain('<时间>');
    expect(output).toContain('<玩家>');
    expect(output).toContain('<可用地点>');
    expect(output.indexOf('<时间>')).toBeGreaterThan(output.indexOf('<系统信息>'));
    expect(output.indexOf('</可用地点>')).toBeLessThan(output.indexOf('</系统信息>'));
  });

  it('递归过滤所有 $ 前缀键，并用紧凑 YAML 序列化正常字段', () => {
    const render = compilePromptRenderer();
    const output = render({
      stat_data: {
        世界信息: { 时间: { 年: 1200, 月: 1, 日: 2, 时: 3, 分: 4 } },
        user数据: {
          所在位置: '大理/无量山/山脚废农舍/屋内',
          备注: '他说"取{秘籍}"，明日再来',
          $meta: { 来源: '内部' },
          关系网: { 黄蓉: '知己/90', $template: { 不应发送: true } },
        },
        角色数据: {},
      },
    }, () => undefined);
    expect(output).toContain('黄蓉: 知己/90');
    expect(output).not.toMatch(/\$meta|\$template/);
  });

  it('保留既有字段投影，同时声明事件、地点边界与静态前置战力规则', () => {
    expect(promptSource).not.toContain('function toCompact');
    expect(promptSource).toContain("getvar('stat_data.前端变量.周围地点'");
    expect(promptSource).toContain('<参与事件>');
    expect(promptSource).toContain('toPromptYaml');
    expect(promptSource).toContain('前三段相同仅表示同一活动区，不代表人物面对面同场');
    expect(variableGuidanceSource).toContain('第四级不参加白名单匹配');
    expect(variableGuidanceSource).toContain('`玩家奖励`');
    expect(worldHistoryPromptSource).toContain('角色|基础:数值|功法类型:功法名=战力;...');
    expect(worldHistoryPromptSource).not.toContain('角色|位置:完整路径|基础:数值');
    expect(worldHistoryPromptSource.indexOf('<战斗判定规则>')).toBeLessThan(worldHistoryPromptSource.indexOf('<数值区>'));
    expect(memoryPromptSource).not.toContain('平行世界参考');
    expect(memoryPromptSource).toContain('当前时间线已经发生的事实');
  });

  it('变量模板覆盖世界时间 360 天历、参与事件玩家奖励、鞭法与权限', () => {
    expect(variableTemplateSource).toContain('武侠历每年固定 12 个月、每月固定 30 日');
    expect(variableTemplateSource).toContain('一次性完整写入年月日时分五个字段');
    expect(variableTemplateSource).toContain('玩家奖励:object[可修改]');
    expect(variableTemplateSource).toContain('状态效果:object[只读]');
    expect(variableTemplateSource).toContain('棍锤,鞭法');
    expect(variableTemplateSource).toContain('只允许修改已有任务的任务执行情况');
  });

  it('约束分钟时间、实际耗时、card_thinking 闭合标签与事件节点一致性', () => {
    expect(cotPromptSource).toContain('<card_thinking>');
    expect(cotPromptSource).toContain('</card_thinking>');
    expect(cotPromptSource).toContain('<事件记录规则>');
    expect(cotPromptSource).toContain('准备不等于完成');
    expect(variableGuidanceSource).toContain('旧完整时间 + 正文耗时 = 新完整时间');
    expect(variableGuidanceSource).toContain('一次性完整写入 `年/月/日/时/分` 五个字段');
    expect(variableGuidanceSource).toContain('跨城远行、长期养伤、闭关修炼等可经过数日');
  });

  it('cot 根据参与事件和后续事件线索只输出对应的一套互斥审查规则', () => {
    const render = compilePromptRenderer(cotPromptSource);
    const renderMode = (参与事件: unknown, 后续事件线索: unknown) =>
      render({}, path => {
        if (path === 'stat_data.参与事件') return 参与事件;
        if (path === 'stat_data.后续事件线索') return 后续事件线索;
        return undefined;
      });
    const active = renderMode({ '射雕第一回01-测试事件': {} }, { '射雕第一回02-后续事件': '后续线索' });
    const bridge = renderMode({}, { '射雕第一回02-后续事件': '后续线索' });
    const idle = renderMode({}, {});

    expect(active).toContain('<事件记录规则>');
    expect(active).toContain('08.');
    expect(bridge).not.toContain('<事件记录规则>');
    expect(bridge).toContain('读取<后续事件线索>');
    expect(idle).not.toContain('<事件记录规则>');
    expect(idle).not.toContain('读取<后续事件线索>');
    expect(idle).toContain('不把附近传闻视为已触发事件');
  });

  it('世界背景提供可复用的写实叙事表现标尺', () => {
    expect(worldBackgroundSource).toContain('<叙事表现标尺>');
    expect(worldBackgroundSource).toContain('</叙事表现标尺>');
    expect(worldBackgroundSource).toContain('传说：基本失传的时代级武学');
    expect(worldBackgroundSource).toContain('其本质仍是血肉之躯，同样会受伤、疲惫、衰老');
    expect(worldBackgroundSource).toContain('陆地神仙：江湖对极少数武道巅峰传奇人物的尊称');
  });

  it('可前往地点按一级/二级输出紧凑 YAML，去重且保留不同层级的完整含义', () => {
    const render = compilePromptRenderer(promptSource);
    const surround = {
      当前活动区: '大理/无量山/山脚废农舍',
      附近地点: [
        '大理/无量山/断魂崖',
        '大理/无量山/后山森林',
        '大理/无量山/断魂崖',
        '大理/万劫谷/谷外古道',
        '大理/云南/无量山',
      ],
      目标事件地点: ['大理/无量山/山脚废农舍/舍外'],
      地图移动目的地: ['大理/大理城/镇南王府/正厅'],
    };
    const variables = {
      stat_data: {
        世界信息: { 时间: { 年: 1202, 月: 3, 日: 19, 时: 11, 分: 30 } },
        user数据: { 所在位置: '大理/无量山/山脚废农舍/屋内' },
        角色数据: {},
        前端变量: { 周围地点: surround },
      },
    };
    const output = render(variables, path =>
      path === 'stat_data.前端变量.周围地点' ? surround : undefined,
    );
    const location = output.match(/<可用地点>([\s\S]*?)<\/可用地点>/)?.[1] || '';
    expect(location).toContain('可前往:');
    expect(location).toContain('  大理:');
    expect(location).toContain('    无量山: [断魂崖, 后山森林, 山脚废农舍/舍外]');
    expect(location).toContain('    万劫谷: [谷外古道]');
    expect(location).toContain('    云南: [无量山]');
    expect(location).toContain('    大理城: [镇南王府/正厅]');
    expect(location).not.toContain('  - 大理/无量山/断魂崖');
    expect(location).toContain('移动时须拼回完整一级/二级/三级[/四级]路径');
    expect((location.match(/断魂崖/g) || []).length).toBe(1);
  });

  it('可执行渲染只读历史、四级 NPC 分层注入和分组地点白名单', () => {
    const render = compilePromptRenderer(`${worldHistoryPromptSource}\n${promptSource}`);
    const eventKey = '射雕第七回02-初遇黄蓉';
    const values: Record<string, unknown> = {
      'stat_data.世界事件': {
        往事: {
          时间: { 年: 1219, 月: 10, 日: 1, 时: 8 },
          地点: '大宋/张家口/城门',
          概要: '旧事已了',
        },
      },
      'stat_data.参与事件': {
        [eventKey]: {
          描述: '1219年10月20日13时 到 15时，大宋/张家口/大酒店发生相遇。',
          结局: '三人相识。',
          insert: {},
          update: { 黄蓉: { 所在位置: '大宋/张家口/大酒店' } },
          delete: {},
          分支标记: { 黄蓉对郭靖变心: 1 },
        },
      },
      'stat_data.前端变量.周围地点': {
        当前活动区: '大宋/张家口/张家口镇',
        附近地点: ['大宋/张家口/张家口镇', '只有/二级'],
        目标事件地点: ['蒙古/大漠/荒山/山顶'],
        地图移动目的地: [],
      },
    };
    const variables = {
      stat_data: {
        世界信息: { 时间: { 年: 1219, 月: 10, 日: 20, 时: 13 } },
        user数据: { 用户名: '郭靖', 出生年份: 1200, 所在位置: '大宋/张家口/张家口镇/城门', $meta: { hidden: true } },
        参与事件: values['stat_data.参与事件'],
        角色数据: {
          同场侠客: { 所在位置: '大宋/张家口/张家口镇/城门', 性格: '豪爽', 状态: '健康', 功法: { 长拳: { 掌握程度: '小成' } } },
          黄蓉: { 所在位置: '金国/中都/赵王府/后院', 性格: '机敏', 状态: '健康', 功法: { 兰花拂穴手: { 掌握程度: '精通' } } },
          同区路人: { 所在位置: '大宋/张家口/张家口镇/客店', 身份: '茶客', 性格: '热心', 状态: '健康', 功法: { 粗浅拳: { 掌握程度: '初窥门径' } }, 初始属性: { 气血: 100 } },
          其他地区: { 所在位置: '金国/中都/中都城/街头', 状态: '健康' },
          $template: { 所在位置: '大宋/张家口/张家口镇/城门' },
        },
      },
    };

    const output = render(variables, path => values[path]);

    expect(output.indexOf('<战斗判定规则>')).toBeLessThan(output.indexOf('<数值区>'));
    expect(output).toContain('# 世界历史（近期详细记录，只读）');
    // 同活动区人物与参与事件关键人物均完整注入（不再按四级场景降级丢失功法/性格）
    expect(output).toContain('同场侠客');
    expect(output).toContain('长拳');
    expect(output).toContain('黄蓉');
    expect(output).toContain('兰花拂穴手');
    expect(output).toContain('同区路人');
    expect(output).toContain('热心');
    expect(output).toContain('粗浅拳');
    expect(output).not.toContain('初始属性');
    expect(output).not.toContain('<同活动区其余人物简录>');
    // 非同活动区且非参与事件人物与 $template/$meta 均排除
    expect(output).not.toContain('其他地区');
    expect(output).not.toContain('$template');
    expect(output).not.toContain('$meta');
  });
});
