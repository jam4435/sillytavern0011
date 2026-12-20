import { getManifestIndex } from './era-manifest-index.js';
import {
  eventVariableDependencies,
  isEventPlainObject,
  isLegacyTimeTrigger,
  validateEventCondition,
} from './era-event-schema.js';

const manifestDependencies = new WeakMap();
const common = [
  '世界信息.时间', 'user数据.所在位置', '事件系统', '参与事件', '事件分支结果', '世界事件',
  '后续事件线索', '后续事件线索计数', '前端变量.事件结算进度', '前端变量.事件运行时键版本',
];

function normalizePath(raw) {
  if (Array.isArray(raw)) {
    if (raw.some(key => !(typeof key === 'string' || Number.isInteger(key)) || /[.\[\]]/.test(String(key)))) return null;
    raw = raw.join('.');
  }
  if (typeof raw !== 'string' || /__(?:DOT|DQUOTE|SQUOTE)__/.test(raw)) return null;
  const path = raw
    .replace(/\[['"]([^.'"\[\]]+)['"]\]/g, '.$1')
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/^stat_data(?:\.|$)/, '');
  if (/[\[\]\\]/.test(path) || path.split('.').some(key => !key.trim())) return null;
  return path;
}

function collect(condition, paths) {
  if (validateEventCondition(condition).length) return false;
  function visit(node) {
    if (node.全部 || node.任一) return (node.全部 || node.任一).every(visit);
    // Time and event completion are covered by the common dependencies.
    if (!node.变量) return true;
    const dependencies = eventVariableDependencies(node.变量);
    if (!dependencies?.length) return false;
    for (const dependency of dependencies) {
      const path = normalizePath(dependency);
      if (!path) return false;
      paths.add(path);
    }
    return true;
  }
  return visit(condition);
}

function dependenciesFor(index, stat, definitions) {
  let cached = manifestDependencies.get(index);
  if (!cached) {
    cached = new Set(common);
    for (const entry of index.entryByKey.values()) {
      if ((entry.conditional || entry.triggerCondition) && !collect(entry.triggerCondition, cached)) return null;
    }
    if (index.conditionalKeys.some(key => !index.entryByKey.get(key)?.triggerCondition)) return null;
    manifestDependencies.set(index, cached);
  }
  const paths = new Set(cached);
  // Hydration can replace placeholders without changing the manifest or the definition map.
  // Always reconsider runtime conditions, including overrides supplied by history checkout.
  for (const [key, definition] of Object.entries(definitions || {})) {
    const condition = definition?.触发条件;
    const entry = index.entryByKey.get(key);
    if (condition && (condition === entry?.triggerCondition || isLegacyTimeTrigger(condition))) continue;
    if (!collect(condition, paths)) return null;
  }
  const overrides = stat.事件系统?.未发生事件 ?? {};
  if (!isEventPlainObject(overrides)) return null;
  for (const condition of Object.values(overrides)) {
    if (!isLegacyTimeTrigger(condition) && !collect(condition, paths)) return null;
  }
  return paths;
}

function currentWrite(detail, previous) {
  const { mk, message_id: messageId, editLogs, selectedMks } = detail;
  if (selectedMks && (!Array.isArray(selectedMks) || selectedMks[messageId] !== mk)) return null;
  if (detail.modifiedPaths !== undefined || detail.changes !== undefined) {
    const paths = detail.modifiedPaths ?? detail.changes.map(change => change.path);
    return { paths, source: 'actual', cursor: null };
  }
  if (!mk || typeof mk !== 'string' || !Number.isInteger(messageId)) return null;
  let entries = Array.isArray(editLogs) ? editLogs : editLogs?.[mk];
  if (typeof entries === 'string') {
    entries = JSON.parse(entries.replace(/^\s*\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60\s*$/g, ''));
  }
  if (isEventPlainObject(entries)) entries = [entries];
  if (!Array.isArray(entries) || !entries.length || entries.some(entry =>
    !isEventPlainObject(entry) || (entry.op !== undefined && !['update', 'insert', 'delete'].includes(entry.op))
  )) return null;
  // Ledger compaction, replacement or a same-floor reroll can invalidate a length-only offset.
  const signatures = entries.map(entry => JSON.stringify(entry));
  const appended = previous?.mk === mk && previous.messageId === messageId &&
    signatures.length > previous.signatures.length &&
    previous.signatures.every((signature, i) => signatures[i] === signature);
  return {
    paths: entries.slice(appended ? previous.signatures.length : 0).map(entry => entry.path),
    source: appended ? 'delta' : 'current-mk',
    cursor: { mk, messageId, signatures },
  };
}

// The caller owns the cursor per chat and must discard it on context changes.
// No scheduler or persistent state is touched here. Unknown evidence always runs the full check.
export function classifyEventWrite(detail, manifest, { previous, definitions } = {}) {
  const full = { check: true, paths: [], source: 'full', cursor: null };
  const actions = detail?.actions;
  const stat = detail?.stat ?? detail?.statWithoutMeta;
  if (!actions?.apiWrite || actions.resync || detail.historyCheckout ||
      !Array.isArray(manifest?.events) || !isEventPlainObject(stat)) return full;
  try {
    // The normal ERA API path also rolls back and reapplies the *latest* floor.
    // A historical target, a standalone rollback or an unverified branch is not that path.
    if (actions.rollback || actions.apply) {
      if (!actions.apply || !detail.mk || !Array.isArray(detail.selectedMks) ||
          detail.message_id !== detail.selectedMks.length - 1) return full;
    }
    const evidence = currentWrite(detail, previous);
    if (!Array.isArray(evidence?.paths) || !evidence.paths.length) return full;
    const paths = [...new Set(evidence.paths.map(normalizePath))];
    if (paths.includes(null)) return full;
    if (actions.rollback && evidence.source !== 'actual') {
      const branch = JSON.stringify(detail.selectedMks);
      evidence.cursor.branch = branch;
      // Reapplying can drop an old operation. If the old prefix cannot be proven,
      // checking just the surviving paths would miss the removed operation.
      if (evidence.source !== 'delta' || previous?.branch !== branch) return { ...full, cursor: evidence.cursor };
    }
    const dependencies = dependenciesFor(getManifestIndex(manifest), stat, definitions);
    if (!dependencies) return full;
    const check = paths.some(path => {
      if (/^角色数据(?:$|\.[^.]+(?:$|\.所在位置(?:\.|$)))/.test(path)) return true;
      for (const dependency of dependencies) {
        if (path === dependency || path.startsWith(dependency + '.') || dependency.startsWith(path + '.')) return true;
      }
      return false;
    });
    return { ...evidence, paths, check };
  } catch {
    return full;
  }
}
