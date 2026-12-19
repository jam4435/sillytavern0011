// 原位重生成会复用 messageId 和 swipe_id，只有 ERA 的消息密钥能区分两版正文。
export function readTurnTarget() {
  const message = globalThis.getChatMessages?.(-1, { include_swipes: true })?.[0];
  if (!message) return null;
  const swipe = message.swipe_id ?? 0;
  const text = message.swipes?.[swipe] ?? message.message ?? '';
  return {
    messageId: message.message_id,
    swipe,
    mk: /<era_data>[^<]*?"era-message-key"\s*[=:]\s*"([^"]+)"/.exec(text)?.[1],
  };
}

export function assertTurnTarget(original, messageId) {
  const current = readTurnTarget();
  if ((current && current.messageId !== messageId) ||
      (original && (!current || original.messageId !== messageId || current.swipe !== original.swipe ||
        (original.mk && original.mk !== current.mk)))) {
    throw new Error('回合目标楼层、swipe 或 MK 已变化');
  }
}

function readEntries(meta, mk) {
  const raw = meta?.EditLogs?.[mk];
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\s*\x60{3}(?:json)?\s*|\s*\x60{3}\s*$/g, ''));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 仅保留计数差分。回合开始发生在旧 swipe 回滚前，过期删除的线索此时已不在字典里。
export function snapshotCounters(variables, target) {
  const counters = variables?.stat_data?.后续事件线索计数 ?? {};
  const meta = variables?.ERAMetaData;
  const mk = meta?.SelectedMks?.[target?.messageId] ?? target?.mk;
  const debits = new Map();
  const touched = new Set();
  const entries = readEntries(meta, mk);
  for (const entry of entries ?? []) {
    const key = /^后续事件线索计数\.(.+)$/.exec(entry?.path)?.[1];
    if (!key) continue;
    touched.add(key);
    const before = Number(entry.value_old);
    if ((entry.op === 'update' && before > 1 && Number(entry.value_new) === before - 1) ||
        (entry.op === 'delete' && before === 1)) {
      debits.set(key, before);
    }
  }
  return { messageId: target?.messageId, mk, keys: new Set(Object.keys(counters)), debits, touched, hasLog: !!entries };
}

export function eligibleCounters(start, previous, variables, messageId) {
  if (!start) return new Set();
  const target = readTurnTarget();
  const current = snapshotCounters(variables, target ?? { messageId });
  const counters = variables?.stat_data?.后续事件线索计数 ?? {};
  const prior = start.messageId === messageId ? start : previous;
  if (target?.mk && target.mk !== current.mk) throw new Error('当前回复与 ERA 账本尚未对齐');
  if (!prior) return start.keys;
  if (!current.hasLog || !current.mk || !prior.mk || current.mk === prior.mk) return new Set();
  // 仅在旧扣减确实回滚、且新 MK 没有插入或改写此线索时补扣。
  return new Set([...prior.debits].filter(([key, before]) =>
    !current.touched.has(key) && counters[key] === before,
  ).map(([key]) => key));
}
