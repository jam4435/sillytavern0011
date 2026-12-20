import { readEventManifest } from './encounter-fixtures.mjs';
import { describe, expect, it } from 'vitest';
import { loadEventDefinitions } from './era-event-loader.js';
import { classifyEventWrite } from './era-event-write-filter.js';
import { getManifestIndex, locationMatcher } from './era-manifest-index.js';
import { getEventMetadata } from './era-utils.js';

const manifest = readEventManifest();
const time = { op: 'update', path: '世界信息.时间.日', value_new: 2 };
const unrelated = { op: 'update', path: 'user数据.年龄', value_new: 18 };
const api = {
  mk: 'now', message_id: 1, actions: { apiWrite: true }, stat: { 事件系统: {} },
  selectedMks: ['old', 'now'], editLogs: { old: [time], now: [unrelated] },
};

describe('manifest 实例索引', () => {
  it('同地索引不遮蔽补全后的地点变化', () => {
    const scope = '大宋/临安府/牛家村';
    const key = manifest.indexes.byLocation[scope][0];
    const definitions = { [key]: { 事件地点: scope } };
    const matches = locationMatcher(manifest, scope, definitions);
    expect(matches(key)).toBe(true);
    definitions[key].事件地点 = '大理/云南/无量山';
    expect(matches(key)).toBe(false);
  });
  it('共享索引并按实例、版本和目录替换失效', () => {
    const catalog = { ...manifest };
    const first = getManifestIndex(catalog);
    expect(getManifestIndex(catalog)).toBe(first);
    expect(first.byLocation).toBe(manifest.indexes.byLocation);
    expect(first.conditionalKeys).toEqual(manifest.indexes.conditional);
    expect(getManifestIndex({ ...catalog })).not.toBe(first);
    catalog.contentHash = 'changed';
    const second = getManifestIndex(catalog);
    expect(second).not.toBe(first);
    catalog.events = [];
    expect(getManifestIndex(catalog).entryByKey.size).toBe(0);
  });

  it('加载分片保留共享功法表但不写入可枚举的数据', async () => {
    const runtimeKey = '射雕第七回02-初遇黄蓉';
    const skillNames = ['凌波微步'];
    const provider = {
      loadManifest: async () => ({ skillNames, events: [{ runtimeKey, sourceName: runtimeKey, kind: 'ordinary' }] }),
      loadDefinitions: async () => ({
        [runtimeKey]: {
          事件地点: '大宋/张家口/大酒店', 事件引子: '相逢', 事件概要: '初遇', 参与人物: ['黄蓉'],
          触发条件: { 类型: '时间', 年: 1219, 月: 10, 日: 20 },
        },
      }),
    };
    const definitions = await loadEventDefinitions([runtimeKey], { provider });
    expect(getEventMetadata(definitions[runtimeKey]).skillNames).toBe(skillNames);
    expect(JSON.stringify(definitions)).not.toContain('skillNames');
  });
});

describe('writeDone 分类', () => {
  it('只看当前 MK，优先本次实际修改，兼容旧字符串和单对象记录', () => {
    expect(classifyEventWrite(api, manifest)).toMatchObject({ check: false, source: 'current-mk' });
    for (const now of [time, [time], JSON.stringify([time]), '```json\n' + JSON.stringify([time]) + '\n```']) {
      const detail = { ...api, editLogs: { now } };
      expect(classifyEventWrite(detail, manifest)).toMatchObject({ check: true, source: 'current-mk' });
      expect(classifyEventWrite({ ...detail, modifiedPaths: [unrelated.path] }, manifest))
        .toMatchObject({ check: false, source: 'actual' });
    }
  });

  it('同 MK 仅在旧条目前缀完全相同时使用增量', () => {
    const previous = classifyEventWrite({ ...api, editLogs: { now: [time] } }, manifest).cursor;
    const classify = (now: unknown[]) => classifyEventWrite({ ...api, editLogs: { now } }, manifest, { previous });
    expect(classify([time, unrelated])).toMatchObject({ check: false, source: 'delta' });
    expect(classify([{ ...time, value_new: 3 }, unrelated])).toMatchObject({ check: true, source: 'current-mk' });
    expect(classify([time])).toMatchObject({ check: true, source: 'current-mk' });
  });

  it('ERA 末楼 API 重放只跳过同分支的已证实增量，历史重放和截断不得跳过', () => {
    const actions = { apiWrite: true, apply: true, rollback: true };
    const first = classifyEventWrite({ ...api, actions, editLogs: { now: [time] } }, manifest);
    expect(first.check).toBe(true);
    const appended = { ...api, actions, editLogs: { now: [time, unrelated] } };
    const previous = first.cursor;
    const next = classifyEventWrite(appended, manifest, { previous });
    expect(next).toMatchObject({ check: false, source: 'delta' });
    for (const patch of [
      { selectedMks: ['other', 'now'] }, { selectedMks: ['old', 'now', 'later'] },
      { actions: { ...actions, resync: true } }, { editLogs: { now: [unrelated] } },
    ]) {
      expect(classifyEventWrite({ ...appended, ...patch }, manifest, { previous }).source).toBe('full');
    }
    expect(classifyEventWrite({ ...api, actions }, manifest, { previous: next.cursor }).check).toBe(true);
  });

  it.each([
    '世界信息', 'stat_data.user数据["所在位置"]', '角色数据.张三.所在位置', '角色数据.张三',
    'user数据.用户名', '角色数据.神雕.关系网.墨逸', 'user数据.境界', 'user数据.初始属性.悟性',
    'user数据.包裹.陈年烈酒.数量', 'user数据.功法.玄铁剑法.掌握程度', '后续事件线索', '后续事件线索计数',
    '参与事件', '事件分支结果', '事件系统.已完成事件.甲',
  ])('匹配真实 manifest 依赖或其父子路径 %s', path => {
    expect(classifyEventWrite({ ...api, modifiedPaths: [path] }, manifest))
      .toMatchObject({ check: true, source: 'actual' });
  });

  it('合并实时覆盖和后加载条件，递归识别全部和任一', () => {
    const condition = { 任一: [{ 全部: [{ 变量: unrelated.path, 大于: 12 }] }] };
    const definitions: Record<string, unknown> = {};
    expect(classifyEventWrite(api, manifest, { definitions }).check).toBe(false);
    definitions.新 = { 触发条件: condition };
    expect(classifyEventWrite(api, manifest, { definitions }).check).toBe(true);
    const stat = { 事件系统: { 未发生事件: { 新: condition } } };
    expect(classifyEventWrite({ ...api, stat }, manifest).check).toBe(true);
  });

  it('未知日志、回放、检出、缺失证据和不支持的条件均全查', () => {
    for (const detail of [
      { editLogs: { now: 'invalid' } }, { editLogs: { old: [time] } }, { selectedMks: [null, 'other'] },
      { actions: { apiWrite: true, rollback: true } }, { actions: { apiWrite: true, resync: true } },
      { historyCheckout: true }, { modifiedPaths: [] }, { modifiedPaths: [''] },
      { stat: { 事件系统: { 未发生事件: { 新: { 未知: true } } } } },
    ]) {
      expect(classifyEventWrite({ ...api, ...detail }, manifest)).toMatchObject({ check: true, source: 'full' });
    }
    expect(classifyEventWrite(api, { events: [{ runtimeKey: '甲', conditional: true }] }).source).toBe('full');
  });
});
