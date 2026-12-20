// 奇遇奖励只从参与快照结算。模板和旧差分均不能覆盖显式的空奖励。
const MASTERY = ['初窥门径', '略有小成', '融会贯通', '炉火纯青', '出神入化'];
const ITEM_GRADES = ['凡品', '精品', '珍品', '极品', '绝品', '神品'];
const BOOK_GRADES = ['粗浅', '传家', '上乘', '镇派', '绝世', '传说'];
const skillSets = new WeakMap();

export function encounterSkillSet(names) {
  if (!Array.isArray(names)) return undefined; // 旧 manifest 没有功法索引。
  if (!skillSets.has(names)) skillSets.set(names, new Set(names));
  return skillSets.get(names);
}

function check(valid, field) {
  if (!valid) throw new Error(`玩家奖励无效: ${field}`);
}

function record(value, field) {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  for (const name of Object.keys(value)) {
    check(name && name.trim() === name && !/[.$]/.test(name) && !Object.hasOwn(Object.prototype, name) && name !== 'prototype', field);
  }
  return value;
}

function amount(value, field, minimum = 0) {
  check(Number.isSafeInteger(value) && value >= minimum, field);
  return value;
}

function legacyRewards(source) {
  const insert = source.insert?.user数据;
  const update = source.update?.user数据;
  if (!insert && !update) return undefined;
  const result = {};
  if (update?.修为 !== undefined) result.修为增量 = Number(update.修为);
  const arts = { ...insert?.武功, ...insert?.功法, ...update?.武功, ...update?.功法 };
  if (Object.keys(arts).length) {
    result.获得功法 = Object.fromEntries(Object.entries(arts).map(([name, art]) => [
      name === '左右互搏' ? '左右互搏之术' : name,
      { 掌握程度: typeof art === 'string' ? art : art?.掌握程度 },
    ]));
  }
  if (insert?.包裹) {
    result.获得物品 = Object.fromEntries(Object.entries(insert.包裹).map(([name, item]) => {
      const copy = { ...item };
      delete copy.使用状态;
      return [name, copy];
    }));
  }
  if (update?.银两 !== undefined) {
    (result.获得物品 ??= {}).白银 = { 类型: '杂物', 品阶: '凡品', 物品描述: '以两计的白银。', 数量: Number(update.银两) };
  }
  if (update?.包裹) {
    result.消耗物品 = Object.fromEntries(Object.entries(update.包裹).map(([name, item]) => [name, -Number(item?.数量)]));
  }
  return result;
}

export function normalizePlayerRewards(source, knownSkills) {
  const rewards = Object.hasOwn(source, '玩家奖励') ? source.玩家奖励 : legacyRewards(source);
  if (rewards === undefined) return undefined;
  const result = {};
  for (const [key, value] of Object.entries(record(rewards, '玩家奖励'))) {
    if (key === '修为增量') {
      result[key] = amount(value, key);
      continue;
    }
    check(['获得功法', '获得物品', '消耗物品'].includes(key), key);
    result[key] = {};
    for (const [name, data] of Object.entries(record(value, key))) {
      if (key === '消耗物品') {
        result[key][name] = amount(data, name, 1);
      } else if (key === '获得功法') {
        check(!knownSkills || knownSkills.has(name), name);
        check(MASTERY.includes(data?.掌握程度) && Object.keys(data).length === 1, name);
        result[key][name] = { 掌握程度: data.掌握程度 };
      } else {
        record(data, name);
        amount(data.数量, name, 1);
        check(['装备', '药品', '杂物', '秘籍'].includes(data.类型), name);
        check((data.类型 === '秘籍' ? BOOK_GRADES : ITEM_GRADES).includes(data.品阶), name);
        check(typeof data.物品描述 === 'string' && data.物品描述.trim(), name);
        if (data.类型 === '装备') check(['武器', '护甲', '鞋履', '饰品'].includes(data.部位), name);
        if (data.类型 === '药品') check(['回复', '临时增幅', '永久增幅', '特殊'].includes(data.功效类型), name);
        if (data.持续时间 !== undefined) amount(data.持续时间, name, 1);
        if (data.属性修正 !== undefined) {
          for (const [attribute, modifier] of Object.entries(record(data.属性修正, name))) {
            check(['臂力', '根骨', '机敏', '洞察', '气血', '内力'].includes(attribute) && Number.isFinite(modifier), name);
          }
        }
        const fields = ['类型', '品阶', '数量', '物品描述'];
        if (data.类型 === '装备') fields.push('部位', '属性修正');
        if (data.类型 === '药品') {
          fields.push('功效类型');
          if (data.功效类型 !== '特殊') fields.push('属性修正');
          if (data.功效类型 === '临时增幅') fields.push('持续时间');
        }
        check(Object.keys(data).every(field => fields.includes(field)), name);
        result[key][name] = { ...data, ...(data.属性修正 ? { 属性修正: { ...data.属性修正 } } : {}) };
      }
    }
  }
  return result;
}

// 同批次按事件顺序计算最终值，写入绝对数值，和完成标志一起提交一笔 ERA 事务。
export function buildPlayerRewardOperations(user, rewards) {
  if (!rewards.length) return [];
  check(user && typeof user === 'object' && !Array.isArray(user), '存档缺少 user数据');
  const insert = {}, update = {}, remove = {};
  const items = new Map(), arts = new Map();
  let cultivation = user?.修为 ?? 0;
  for (const reward of rewards) {
    if (reward.修为增量) cultivation = amount(amount(cultivation, '已有修为') + reward.修为增量, '修为');
    for (const [name, art] of Object.entries(reward.获得功法 || {})) {
      if (user.功法 !== undefined) check(user.功法 && typeof user.功法 === 'object' && !Array.isArray(user.功法), '存档功法');
      const current = arts.get(name) ?? user?.功法?.[name];
      const level = typeof current === 'string' ? current : current?.掌握程度;
      if (current !== undefined) check(MASTERY.includes(level), name);
      if (MASTERY.indexOf(level) < MASTERY.indexOf(art.掌握程度)) arts.set(name, art);
    }
    if ((reward.消耗物品 || reward.获得物品) && user.包裹 !== undefined) {
      check(user.包裹 && typeof user.包裹 === 'object' && !Array.isArray(user.包裹), '存档包裹');
    }
    for (const [name, count] of Object.entries(reward.消耗物品 || {})) {
      const current = items.has(name) ? items.get(name) : user?.包裹?.[name];
      if (!current) continue;
      const left = amount(current.数量, name) - count;
      items.set(name, left > 0 ? { ...current, 数量: left } : null);
    }
    for (const [name, item] of Object.entries(reward.获得物品 || {})) {
      const current = items.has(name) ? items.get(name) : user?.包裹?.[name];
      items.set(name, current ? { ...current, 数量: amount(amount(current.数量, name) + item.数量, name) } : item);
    }
  }
  if (cultivation !== (user?.修为 ?? 0)) (user?.修为 === undefined ? insert : update).修为 = cultivation;
  for (const [name, art] of arts) {
    const old = user?.功法?.[name];
    const patch = old === undefined ? insert : update;
    (patch.功法 ??= {})[name] = typeof old === 'string' ? art.掌握程度 : art;
  }
  for (const [name, item] of items) {
    const old = user?.包裹?.[name];
    if (!item) {
      if (old) (remove.包裹 ??= {})[name] = {};
    } else if (!old) (insert.包裹 ??= {})[name] = item;
    else if (item.数量 !== old.数量) (update.包裹 ??= {})[name] = { 数量: item.数量 };
  }
  return Object.entries({ insert, update, delete: remove })
    .filter(([, patch]) => Object.keys(patch).length)
    .map(([type, patch]) => ({ type, payload: { user数据: patch } }));
}
