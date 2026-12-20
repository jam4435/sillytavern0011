import { expect, it, vi } from 'vitest';
import { createVariableSnapshotDiff } from '../武侠/utils/variableChanges';
import { clearEraDiagnostics, readEraDiagnostics, recordEraDiagnostic } from '../ERA变量框架/utils/diagnostics';

it('重叠范围与全量过滤一致，保留父节点替换、对象删除和数组下标', () => {
  const before = { a: { x: 1, y: 2 }, b: [{ c: 3 }, { d: 5 }], other: 'old' };
  const scopes = [['a', 'x'], ['b', 1, 'd'], ['b', 1], ['b', 1]];
  for (const after of [{ a: 0, b: [], other: 'new' }, { b: [{ c: 7 }, { d: 8 }] }, { a: {}, b: {} }]) {
    const full = createVariableSnapshotDiff(before, after);
    const expected = full.filter(({ path }) => scopes.some(scope =>
      path.slice(0, scope.length).every((key, index) => key === scope[index])));
    expect(createVariableSnapshotDiff(before, after, scopes)).toEqual(expected);
    expect(createVariableSnapshotDiff(before, after, [])).toEqual(full);
  }
});

it('固定千人快照和连续诊断的对照样本', () => {
  const before = { 角色数据: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [
    '人物' + i, { 状态: '健康', 关系网: { 玩家: '熟识/40' }, 包裹: [{ 数量: 2 }] },
  ])) };
  const after = structuredClone(before);
  after.角色数据.人物401.状态 = '受伤';
  const start = performance.now();
  for (let i = 0; i < 10; i++) {
    expect(createVariableSnapshotDiff(before, after)).toHaveLength(1);
  }
  const fullMs = performance.now() - start;
  const scopedStart = performance.now();
  for (let i = 0; i < 10; i++) {
    expect(createVariableSnapshotDiff(before, after, [['角色数据', '人物401', '状态']])).toHaveLength(1);
  }
  const scopedMs = performance.now() - scopedStart;
  clearEraDiagnostics();
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  try {
    const t = performance.now();
    for (let i = 0; i < 300; i++) recordEraDiagnostic('test', 'sample', { i });
    expect(readEraDiagnostics()).toHaveLength(300);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(5);
    console.info({ fullMs, scopedMs, logMs: performance.now() - t, writes: writes.mock.calls.length });
  } finally {
    writes.mockRestore();
    clearEraDiagnostics();
  }
});
