import { escapeEraData, sanitizeArrays } from '../ERA变量框架/utils/data';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 以路径段比较，不能用点分路径读取带句点、引号的角色名。ERA 在写入前转义键，
// 数组内的复合元素则按 JSON 字符串保存。只转换本次操作触及的叶子。
function storedKey(value, key) {
  if (!isObject(value) || Object.hasOwn(value, key) || !/[.'"]/.test(key)) return key;
  const escaped = Object.keys(escapeEraData({ [key]: 1 }))[0];
  return Object.hasOwn(value, escaped) ? escaped : key;
}

function child(value, key) {
  if (!isObject(value)) return undefined;
  const stored = storedKey(value, key);
  return Object.hasOwn(value, stored) ? value[stored] : undefined;
}

// 事务模拟也必须命中同一储存键，否则 update/delete 会在生成补丁时被错误裁掉。
export function resolveSettlementKeys(stat, payload) {
  if (!isObject(payload) || !isObject(stat)) return payload;
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [
    storedKey(stat, key), resolveSettlementKeys(child(stat, key), value),
  ]));
}

export function buildSettlementProof(expectedStat, operations) {
  const leaves = new Map();
  function collect(patch, expected, path) {
    if (isObject(patch) && Object.keys(patch).length) {
      for (const [key, part] of Object.entries(patch)) collect(part, child(expected, key), [...path, key]);
      return;
    }
    // 先删后插时旧父路径已重建，存在即可；新对象的显式字段由插入路径核验。
    const value = Array.isArray(expected) ? sanitizeArrays(escapeEraData(expected)) : expected;
    leaves.set(JSON.stringify(path), { path, value: isObject(value) ? undefined : value, object: isObject(value) });
  }
  for (const { payload } of operations) collect(payload, expectedStat, []);

  return stat => {
    if (!isObject(stat)) return ['stat_data'];
    const missing = [];
    for (const { path, value, object } of leaves.values()) {
      const actual = path.reduce(child, stat);
      const matches = object ? isObject(actual) : Array.isArray(value)
        ? Array.isArray(actual) && JSON.stringify(sanitizeArrays(escapeEraData(actual))) === JSON.stringify(value)
        : actual === value;
      if (!matches) missing.push(path);
    }
    return missing;
  };
}
