import { log, logWarning } from './era-utils.js';
import { captureTaskGuard } from './era-task-context.js';
import { buildSettlementProof, resolveSettlementKeys } from './era-settlement-proof.js';
import {
  getHistoryEventMessageContext,
  recordHistoryEventForensics,
  snapshotHistoryEventForensics,
  summarizeEventTransactionOperations,
} from '../shared/historyEventForensics';

import {
  emitConfirmedEraVariableWriteDone,
  emitEraVariableWriteAndWait,
  writeDirectChatTransaction,
} from '../shared/directVariableWrite';

const RECENT_SIGNATURE_TTL_MS = 3000;
const pendingSignatures = new Map();
const recentSignatures = new Map();
// An unknown dispatch may have landed even when neither readback nor ACK proves it.
// Keep it blocked until the context changes or an explicit recovery protocol resolves it.
const unconfirmedSignatures = new Map();
const initialMkBindings = new Map();
const MAX_UNCONFIRMED_PER_CHAT = 1000;
const MAX_UNCONFIRMED_TOTAL = 10000;

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function pruneRecentSignatures(now = Date.now()) {
  for (const [signature, timestamp] of recentSignatures) {
    if (now - timestamp > RECENT_SIGNATURE_TTL_MS) {
      recentSignatures.delete(signature);
    }
  }
  for (const signature of initialMkBindings.keys()) {
    if (!pendingSignatures.has(signature) && !recentSignatures.has(signature) && !unconfirmedSignatures.has(signature)) {
      initialMkBindings.delete(signature);
    }
  }
}

function isDuplicateSignature(signature) {
  const now = Date.now();
  pruneRecentSignatures(now);
  return pendingSignatures.has(signature) || recentSignatures.has(signature);
}

function markPending(signature, chatId) {
  pendingSignatures.set(signature, chatId);
}

function findTrackedSignature(signature, initialSignature, mk) {
  pruneRecentSignatures();
  const tracked = key => pendingSignatures.has(key) || recentSignatures.has(key) || unconfirmedSignatures.has(key);
  if (tracked(signature)) return signature;
  if (mk !== null && tracked(initialSignature)) {
    const boundMk = initialMkBindings.get(initialSignature);
    if (boundMk === undefined) initialMkBindings.set(initialSignature, mk);
    if (boundMk === undefined || boundMk === mk) return initialSignature;
  }
  return signature;
}

function hasUnconfirmedCapacity(chatId) {
  const values = [...pendingSignatures.values(), ...unconfirmedSignatures.values()];
  return values.length < MAX_UNCONFIRMED_TOTAL && values.filter(value => value === chatId).length < MAX_UNCONFIRMED_PER_CHAT;
}

function markDone(signature) {
  pendingSignatures.delete(signature);
  recentSignatures.set(signature, Date.now());
}

function releasePending(signature) {
  pendingSignatures.delete(signature);
}

function isEmptyPatch(value) {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function buildInsertPatch(current, patch) {
  if (!isPlainObject(patch)) {
    return current === undefined ? cloneJson(patch) : undefined;
  }

  if (current === undefined) {
    return cloneJson(patch);
  }

  if (!isPlainObject(current)) {
    return undefined;
  }

  const result = {};
  for (const key of Object.keys(patch)) {
    const childPatch = buildInsertPatch(current[key], patch[key]);
    if (childPatch !== undefined) {
      result[key] = childPatch;
    }
  }
  return isEmptyPatch(result) ? undefined : result;
}

function buildUpdatePatch(current, patch) {
  if (current === undefined) {
    return undefined;
  }

  if (!isPlainObject(patch) || !isPlainObject(current)) {
    return deepEqual(current, patch) ? undefined : cloneJson(patch);
  }

  const result = {};
  for (const key of Object.keys(patch)) {
    const childPatch = buildUpdatePatch(current[key], patch[key]);
    if (childPatch !== undefined) {
      result[key] = childPatch;
    }
  }
  return isEmptyPatch(result) ? undefined : result;
}

function buildAssignPatch(current, patch) {
  return deepEqual(current, patch) ? undefined : cloneJson(patch);
}

function buildDeletePatch(current, patch) {
  if (current === undefined) {
    return undefined;
  }

  if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
    return {};
  }

  if (!isPlainObject(current)) {
    return undefined;
  }

  const result = {};
  for (const key of Object.keys(patch)) {
    const childPatch = buildDeletePatch(current[key], patch[key]);
    if (childPatch !== undefined) {
      result[key] = childPatch;
    }
  }
  return isEmptyPatch(result) ? undefined : result;
}

function buildEffectivePatch(action, currentStat, payload) {
  if (!isPlainObject(payload)) {
    return undefined;
  }

  const result = {};
  for (const key of Object.keys(payload)) {
    const current = currentStat?.[key];
    const next =
      action === 'insert'
        ? buildInsertPatch(current, payload[key])
        : action === 'update'
          ? buildUpdatePatch(current, payload[key])
          : action === 'delete'
            ? buildDeletePatch(current, payload[key])
            : buildAssignPatch(current, payload[key]);

    if (next !== undefined) {
      result[key] = next;
    }
  }

  return isEmptyPatch(result) ? undefined : result;
}

function applyInsert(target, patch) {
  if (!isPlainObject(patch)) {
    return;
  }

  for (const key of Object.keys(patch)) {
    if (target[key] === undefined) {
      target[key] = cloneJson(patch[key]);
    } else if (isPlainObject(target[key]) && isPlainObject(patch[key])) {
      applyInsert(target[key], patch[key]);
    }
  }
}

function applyUpdate(target, patch) {
  if (!isPlainObject(patch)) {
    return;
  }

  for (const key of Object.keys(patch)) {
    if (target[key] === undefined) {
      continue;
    }

    if (isPlainObject(target[key]) && isPlainObject(patch[key])) {
      applyUpdate(target[key], patch[key]);
    } else {
      target[key] = cloneJson(patch[key]);
    }
  }
}

function applyAssign(target, patch) {
  if (!isPlainObject(patch)) {
    return;
  }

  for (const key of Object.keys(patch)) {
    target[key] = cloneJson(patch[key]);
  }
}

function applyDelete(target, patch) {
  if (!isPlainObject(patch)) {
    return;
  }

  for (const key of Object.keys(patch)) {
    if (target[key] === undefined) {
      continue;
    }

    if (isPlainObject(patch[key]) && Object.keys(patch[key]).length > 0 && isPlainObject(target[key])) {
      applyDelete(target[key], patch[key]);
    } else {
      delete target[key];
    }
  }
}

function applyPatchToStat(statData, action, patch) {
  if (action === 'insert') {
    applyInsert(statData, patch);
  } else if (action === 'update') {
    applyUpdate(statData, patch);
  } else if (action === 'delete') {
    applyDelete(statData, patch);
  } else {
    applyAssign(statData, patch);
  }
}

function hashStableString(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function normalizeTransactionOperation(operation) {
  if (!isPlainObject(operation) || !isPlainObject(operation.payload)) {
    return null;
  }

  const type = String(operation.type || '').trim();
  if (!['insert', 'update', 'delete'].includes(type)) {
    return null;
  }

  return {
    type,
    payload: cloneJson(operation.payload),
  };
}

// 模拟器仅改写补丁覆盖的对象。完整历史账本和未触碰的兄弟分支始终只读。
function detachPatchParents(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(target, key) || !isPlainObject(value) || !isPlainObject(target[key])) continue;
    target[key] = { ...target[key] };
    detachPatchParents(target[key], value);
  }
}

export function buildTransactionExpectation(currentVariables, operations) {
  const expectedStat = { ...currentVariables?.stat_data };

  const effectiveOperations = [];
  for (const operation of operations) {
    const effectivePatch = buildEffectivePatch(operation.type, expectedStat, operation.payload);
    if (!effectivePatch) continue;
    effectiveOperations.push({
      type: operation.type,
      payload: effectivePatch,
    });
    detachPatchParents(expectedStat, effectivePatch);
    applyPatchToStat(expectedStat, operation.type, effectivePatch);
  }

  return {
    expectedStat,
    effectiveOperations,
  };
}

function patchMatchesExpected(actual, expected, patch, operationType) {
  if (!isPlainObject(patch)) {
    return deepEqual(actual, expected);
  }

  for (const [key, childPatch] of Object.entries(patch)) {
    const actualChild = actual?.[key];
    const expectedChild = expected?.[key];
    if (isPlainObject(childPatch) && Object.keys(childPatch).length > 0 && isPlainObject(expectedChild)) {
      if (!patchMatchesExpected(actualChild, expectedChild, childPatch, operationType)) {
        return false;
      }
      continue;
    }

    if (operationType === 'delete' && expectedChild === undefined) {
      if (actualChild !== undefined) return false;
      continue;
    }

    if (!deepEqual(actualChild, expectedChild)) {
      return false;
    }
  }
  return true;
}

function transactionExpectationMatches(actualStat, expectedStat, effectiveOperations) {
  return effectiveOperations.every(operation =>
    patchMatchesExpected(actualStat, expectedStat, operation.payload, operation.type),
  );
}

function objectContainsPatch(container, patch) {
  if (!isPlainObject(patch)) {
    return deepEqual(container, patch);
  }
  if (!isPlainObject(container)) return false;
  return Object.entries(patch).every(([key, value]) =>
    isPlainObject(value) ? objectContainsPatch(container[key], value) : deepEqual(container[key], value),
  );
}

function getLatestMessageText(message) {
  if (!message) return '';
  for (const key of ['message', 'mes', 'content']) {
    if (typeof message[key] === 'string') return message[key];
  }
  return '';
}

function getCurrentMessageTextOrNull() {
  try {
    const message = getChatMessages(-1, { include_swipes: true })?.[0];
    return message ? getLatestMessageText(message) : null;
  } catch {
    return null;
  }
}

function parseVariableBlocks(message) {
  const text = getLatestMessageText(message);
  if (!text.includes('<Variable')) return [];

  const blocks = [];
  const regex = /<(VariableInsert|VariableEdit|VariableDelete)>\s*([\s\S]*?)\s*<\/\1>/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    try {
      const payload = JSON.parse(match[2]);
      if (isPlainObject(payload)) {
        blocks.push({ tag: match[1], payload });
      }
    } catch {
      // 非 JSON 变量块无法稳定匹配，交给最终 stat_data 回读判断。
    }
  }
  return blocks;
}

function transactionBlocksWritten(message, operations) {
  const expectedTags = {
    insert: 'VariableInsert',
    update: 'VariableEdit',
    delete: 'VariableDelete',
  };
  const blocks = parseVariableBlocks(message);
  return operations.every(operation =>
    blocks.some(
      block => block.tag === expectedTags[operation.type] && objectContainsPatch(block.payload, operation.payload),
    ),
  );
}

function getTransactionMatchValue(detail, keys) {
  if (!isPlainObject(detail)) return undefined;
  for (const key of keys) {
    if (typeof detail[key] === 'string') return detail[key];
  }
  if (isPlainObject(detail.transaction)) {
    for (const key of keys) {
      if (typeof detail.transaction[key] === 'string') return detail.transaction[key];
    }
  }
  return undefined;
}

function matchesTransactionWriteDone(detail, transactionId, transactionSignature) {
  if (isPlainObject(detail) && Array.isArray(detail.transactionIds) && detail.transactionIds.includes(transactionId)) {
    return true;
  }
  const observedTransactionId = getTransactionMatchValue(detail, ['transactionId', 'transaction_id', 'id']);
  if (observedTransactionId) {
    return observedTransactionId === transactionId;
  }

  const observedSignature = getTransactionMatchValue(detail, [
    'transactionSignature',
    'transaction_signature',
    'signature',
  ]);
  return !!observedSignature && observedSignature === transactionSignature;
}

function getTransactionContext(includeMk = true) {
  let chatId = '';
  let messageId = null;
  let swipeId = null;
  let mk = null;
  try {
    chatId = String(SillyTavern?.getCurrentChatId?.() || '');
  } catch {
    // ignore
  }
  try {
    const latestMessage = getChatMessages(-1, { include_swipes: true })?.[0];
    messageId = latestMessage?.message_id ?? latestMessage?.messageId ?? latestMessage?.id ?? null;
    swipeId = latestMessage?.swipe_id ?? latestMessage?.swipeId ?? null;
    mk = getLatestMessageText(latestMessage).match(/"era-message-key"\s*=\s*"([^"]+)"/)?.[1] ?? null;
  } catch {
    // 未能读取楼层时仍可依赖操作签名；未知结果路径会再次回读。
  }
  return { chatId, messageId, swipeId, ...(includeMk ? { mk } : {}) };
}

function getTransactionContextKey() {
  return stableStringify(getTransactionContext());
}

function captureWriteGuard() {
  const assertTask = captureTaskGuard();
  const context = stableStringify(getTransactionContext(false));
  let mk = getTransactionContext().mk;
  const assertContext = () => {
    assertTask();
    const current = getTransactionContext();
    if (stableStringify(getTransactionContext(false)) !== context || (mk !== null && current.mk !== mk)) {
      throw new Error('ERA 写入目标聊天、楼层、swipe 或 MK 已变化');
    }
    if (mk === null && current.mk !== null) {
      mk = current.mk;
      assertContext.onFirstMk?.(mk);
    }
  };
  return assertContext;
}

async function waitForTransactionWriteDone(transactionId, transactionSignature, detail, timeoutMs, timeoutMessage) {
  let timer = null;
  let listener = null;
  let rejectWait = null;
  let settled = false;

  const cleanup = () => {
    listener?.stop();
    listener = null;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const waitForWriteDone = new Promise((resolve, reject) => {
    rejectWait = reject;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    listener = eventOn('era:writeDone', writeDoneDetail => {
      if (!matchesTransactionWriteDone(writeDoneDetail, transactionId, transactionSignature)) {
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(writeDoneDetail);
    });
  });

  const rejectUnknownDispatch = error => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectWait?.(error instanceof Error ? error : new Error(String(error)));
  };

  try {
    const dispatch = eventEmit('era:transactionByObject', detail);
    void Promise.resolve(dispatch).catch(error => {
      logWarning(`ERA 事务事件监听链异常，进入未知结果回读: ${transactionId}`, error);
      rejectUnknownDispatch(error);
    });
  } catch (error) {
    logWarning(`ERA 事务事件发送异常，进入未知结果回读: ${transactionId}`, error);
    rejectUnknownDispatch(error);
  }

  return waitForWriteDone;
}

/**
 * manual_sync 仅入 ERA 的异步队列；eventEmit 完成并不意味着变量重放已完成。
 * 通过唯一 syncId 等待同一笔同步的 writeDone，避免误认其他 resync。
 */
export async function waitForManualSyncWriteDone(reason, timeoutMs = 5000) {
  const syncId = `event-script-sync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise(resolve => {
    let finished = false;
    let listener = null;
    let timer = null;
    const finish = confirmed => {
      if (finished) return;
      finished = true;
      listener?.stop();
      if (timer !== null) clearTimeout(timer);
      resolve(confirmed);
    };

    listener = eventOn('era:writeDone', detail => {
      if (detail?.actions?.resync !== true) return;
      if (detail?.syncId !== syncId && !(
        Array.isArray(detail?.syncIds) && detail.syncIds.includes(syncId)
      )) return;
      finish(true);
    });
    timer = setTimeout(() => {
      logWarning(`ERA 事务兜底 manual_sync 未收到匹配确认: ${reason}`);
      finish(false);
    }, timeoutMs);

    try {
      void Promise.resolve(eventEmit('manual_sync', { syncId })).catch(error => {
        logWarning(`ERA 事务兜底 manual_sync 派发失败: ${reason}`, error);
        finish(false);
      });
    } catch (error) {
      logWarning(`ERA 事务兜底 manual_sync 发送失败: ${reason}`, error);
      finish(false);
    }
  });
}

async function rereadTransactionState(expectedStat, effectiveOperations, reason, assertContext, proof) {
  assertContext();
  let latestMessage = null;
  try {
    latestMessage = getChatMessages(-1, { include_swipes: true })?.[0] || null;
  } catch (error) {
    logWarning(`ERA 事务未知结果后回读最新消息失败: ${reason}`, error);
  }

  const latestVariables = await getVariables({ type: 'chat' });
  assertContext();
  const persisted = proof ? proof(latestVariables?.stat_data).length === 0 :
    transactionExpectationMatches(latestVariables?.stat_data || {}, expectedStat, effectiveOperations);
  const messageWritten = transactionBlocksWritten(latestMessage, effectiveOperations);
  return { persisted, messageWritten, latestMessage, latestVariables };
}

function traceEventTransaction(stage, { transactionId, reason, operations, vars, stat, confirmation }) {
  // 只观测事件相关事务；任何诊断问题都不能改变事件启动/结束流程。
  try {
    const paths = summarizeEventTransactionOperations(operations);
    if (paths.length === 0) return;
    recordHistoryEventForensics(stage, {
      transactionId,
      reason,
      ...getHistoryEventMessageContext(vars),
      confirmedMessageId: typeof confirmation?.message_id === 'number' ? confirmation.message_id : null,
      confirmedMk: typeof confirmation?.mk === 'string' ? confirmation.mk : null,
      operations: paths,
      eventSnapshot: snapshotHistoryEventForensics(stat),
    });
  } catch (error) {
    console.warn('[事件历史取证] ERA 事件事务观测失败', { stage, error });
  }
}

// 串行队列在再次扫描事件前先核对原目标。不得用已部分更新的 stat 重算奖励或扣减。
function rememberSettlement(holder, transactionId, signature, proof, assertContext) {
  const clear = () => {
    if (holder?.pending === pending) delete holder.pending;
  };
  const pending = {
    transactionId,
    async recheck() {
      assertContext();
      const variables = await getVariables({ type: 'chat' });
      assertContext();
      if (proof(variables?.stat_data).length) return false;
      unconfirmedSignatures.delete(signature);
      markDone(signature);
      clear();
      return true;
    },
  };
  if (holder) holder.pending = pending;
  return clear;
}

export async function writeEraTransactionResult(operations, reason = 'era-transaction', options = {}) {
  const assertContext = captureWriteGuard();
  const task = captureTaskGuard();
  const remaining = limit => Math.max(0, Math.min(limit, (task.deadline ?? Infinity) - Date.now()));
  let syncRequested = false;
  const syncOnce = async () => {
    const syncMs = remaining(options.syncTimeoutMs ?? 5000);
    assertContext();
    if (syncRequested || syncMs <= 0) return;
    syncRequested = true;
    await waitForManualSyncWriteDone(reason, syncMs);
    assertContext();
  };
  if (options.verifyFinal && task.settlementEvidence?.pending) return { status: 'unconfirmed' };
  const normalizedOperations = (Array.isArray(operations) ? operations : [])
    .map(normalizeTransactionOperation)
    .filter(Boolean);
  if (normalizedOperations.length === 0 || normalizedOperations.length !== operations.length) {
    log(`跳过空 ERA 事务: ${reason}`);
    return { status: 'invalid' };
  }

  const currentVariables = await getVariables({ type: 'chat' });
  assertContext();
  if (options.verifyFinal) {
    for (const operation of normalizedOperations) {
      operation.payload = resolveSettlementKeys(currentVariables?.stat_data, operation.payload);
    }
  }
  const context = getTransactionContext();
  const makeSignature = value => stableStringify({ context: stableStringify(value), operations: normalizedOperations });
  const transactionSignature = makeSignature(context);
  const signature = `era-transaction:${transactionSignature}`;
  if (context.mk === null) assertContext.onFirstMk = mk => { if (!initialMkBindings.has(signature)) initialMkBindings.set(signature, mk); };
  const trackedSignature = findTrackedSignature(signature, `era-transaction:${makeSignature({ ...context, mk: null })}`, context.mk);
  const beforeStatData = cloneJson(currentVariables?.stat_data || {});
  const { expectedStat, effectiveOperations } = buildTransactionExpectation(currentVariables, normalizedOperations);
  if (effectiveOperations.length === 0) {
    // update 缺少目标、insert 与现有值冲突均可能生成空补丁，不能当成已达成。
    if (normalizedOperations.some(({ type, payload }) =>
      type !== 'delete' && !objectContainsPatch(currentVariables?.stat_data, payload))) {
      return { status: 'invalid' };
    }
    unconfirmedSignatures.delete(trackedSignature);
    log(`跳过无有效变更的 ERA 事务: ${reason}`);
    return { status: 'no-change' };
  }

  const signatureHash = hashStableString(transactionSignature);
  if (isDuplicateSignature(trackedSignature) || unconfirmedSignatures.has(trackedSignature)) {
    recordHistoryEventForensics('era-transaction-duplicate-suppressed', {
      ...getHistoryEventMessageContext(currentVariables),
      reason,
      signatureHash,
      duplicateState: pendingSignatures.has(trackedSignature) ? 'in-flight' : unconfirmedSignatures.has(trackedSignature) ? 'unconfirmed' : 'recently-confirmed',
      recentConfirmedAgeMs: recentSignatures.has(trackedSignature)
        ? Date.now() - recentSignatures.get(trackedSignature)
        : null,
      operationCount: effectiveOperations.length,
    });
    log(`跳过重复 ERA 事务: ${reason}`);
    return { status: pendingSignatures.has(trackedSignature) ? 'duplicate-in-flight' : unconfirmedSignatures.has(trackedSignature) ? 'unconfirmed' : 'duplicate-confirmed' };
  }
  if (!hasUnconfirmedCapacity(context.chatId)) {
    logWarning(`未确认写入过多，暂停新事务以避免丢失去重证据: ${reason}`);
    return { status: 'unconfirmed' };
  }

  const transactionId =
    options.transactionId || `event-script-${hashStableString(transactionSignature)}-${transactionSignature.length}`;
  const detail = {
    transactionId,
    transactionSignature,
    operations: effectiveOperations,
  };
  const proof = options.verifyFinal ? buildSettlementProof(expectedStat, effectiveOperations) : null;
  const waitMs = remaining(options.timeoutMs ?? 20000);
  if (!waitMs && task.deadline <= Date.now()) throw new Error('结算预算已耗尽，拒绝派发新事务');

  traceEventTransaction('era-transaction-before', {
    transactionId, reason, operations: effectiveOperations, vars: currentVariables, stat: beforeStatData,
  });
  markPending(signature, context.chatId);
  const clearEvidence = proof
    ? rememberSettlement(task.settlementEvidence, transactionId, signature, proof, assertContext)
    : () => {};
  const startedAt = Date.now();
  try {
    assertContext();
    const writeDoneDetail = await waitForTransactionWriteDone(
      transactionId,
      transactionSignature,
      detail,
      waitMs,
      options.timeoutMessage ?? `ERA 事务写入完成信号超时: ${reason}`,
    );
    assertContext();
    let finalVariables = await getVariables({ type: 'chat' });
    assertContext();
    // 通用写入维持只读诊断。仅确定性业务事务允许一次带 syncId 的同步，永不补写。
    const mismatches = proof?.(finalVariables?.stat_data);
    if (proof ? mismatches.length : !transactionExpectationMatches(finalVariables?.stat_data || {}, expectedStat, effectiveOperations)) {
      recordHistoryEventForensics('era-transaction-ack-readback-mismatch', {
        ...getHistoryEventMessageContext(finalVariables),
        transactionId,
        reason,
        signatureHash,
        operationCount: effectiveOperations.length,
        ...(proof ? { paths: mismatches.slice(0, 20) } : {}),
      });
      logWarning(`ERA 事务 ACK 已收到，但即时回读与预期不一致: ${reason}`);
      if (proof) {
        await syncOnce();
        finalVariables = await getVariables({ type: 'chat' });
        assertContext();
        if (proof(finalVariables?.stat_data).length) {
          releasePending(signature);
          unconfirmedSignatures.set(signature, context.chatId);
          return { status: 'unconfirmed' };
        }
      }
    }
    assertContext();
    await emitConfirmedEraVariableWriteDone({
      source: 'event-script',
      operation: 'replace',
      reason,
      eventName: 'era:transactionByObject',
      refreshHint: 'event-state',
      confirmation: writeDoneDetail,
      detail,
      beforeStatData,
      afterStatData: cloneJson(finalVariables?.stat_data || {}),
    });
    traceEventTransaction('era-transaction-confirmed', {
      transactionId, reason, operations: effectiveOperations, vars: finalVariables,
      stat: finalVariables?.stat_data, confirmation: writeDoneDetail,
    });
    markDone(signature);
    clearEvidence();
    log(`ERA 事务写入完成: ${reason}`);
    return { status: 'confirmed' };
  } catch (error) {
    // A dispatched write is not cancellable. Never read or synchronize a new target.
    try {
      assertContext();
    } catch {
      releasePending(signature);
      unconfirmedSignatures.set(signature, context.chatId);
      return { status: 'unconfirmed' };
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    recordHistoryEventForensics('era-transaction-unconfirmed', {
      ...getHistoryEventMessageContext(currentVariables),
      transactionId, reason, signatureHash,
      elapsedMs: Date.now() - startedAt,
      isTimeout: /超时|timeout/i.test(errorMessage),
      error: errorMessage,
      operationCount: effectiveOperations.length,
    });
    logWarning(`ERA 事务结果未知，开始回读消息与最终变量: ${reason}`, error);
    let reread;
    try {
      reread = await rereadTransactionState(expectedStat, effectiveOperations, reason, assertContext, proof);
      if (error?.eraWriteNotApplied === true && reread.latestMessage && !reread.messageWritten &&
        deepEqual(reread.latestVariables?.stat_data || {}, beforeStatData)) {
        releasePending(signature);
        clearEvidence();
        logWarning(`ERA 明确报告未执行且回读无变化，可手动重试: ${reason}`, error);
        return { status: 'failed' };
      }
      if (reread.persisted || reread.messageWritten) {
        logWarning(
          `ERA 事务${reread.persisted ? '最终变量已落库' : '变量块已写入消息'}但 writeDone 未确认，` +
            `执行 manual_sync 且禁止自动重发: ${reason}`,
        );
        if (!reread.persisted) {
          // 消息变量块已经落下时，必须等待 ERA 同一笔同步真正结束后再回读。
          // 超时也只读最终状态，不自动重放不确定的事务。
          await syncOnce();
          reread = await rereadTransactionState(expectedStat, effectiveOperations, reason, assertContext, proof);
        } else if (!proof) {
          // 最终 stat 已可直接证明落地；后台同步仅用于对齐 ERA，不阻塞确认。
          try {
            assertContext();
            void Promise.resolve(eventEmit('manual_sync')).catch(syncError => {
              logWarning(`ERA 已落库事务的后台 manual_sync 失败: ${reason}`, syncError);
            });
          } catch (syncError) {
            logWarning(`ERA 已落库事务的后台 manual_sync 发送失败: ${reason}`, syncError);
          }
        }
      }

      recordHistoryEventForensics('era-transaction-reread-result', {
        ...getHistoryEventMessageContext(reread.latestVariables),
        transactionId, reason, signatureHash,
        elapsedMs: Date.now() - startedAt,
        persisted: reread.persisted,
        messageWritten: reread.messageWritten,
        outcome: reread.persisted ? 'confirmed-by-reread' : reread.messageWritten ? 'message-only' : 'unconfirmed',
      });
      if (reread.persisted) {
        assertContext();
        await emitConfirmedEraVariableWriteDone({
          source: 'event-script',
          operation: 'replace',
          reason,
          eventName: 'era:transactionByObject',
          refreshHint: 'event-state',
          confirmation: {
            message_id: reread.latestMessage?.message_id ?? reread.latestMessage?.messageId ?? undefined,
            transactionId,
            transactionIds: [transactionId],
          },
          detail,
          beforeStatData,
          afterStatData: cloneJson(reread.latestVariables?.stat_data || {}),
        });
        traceEventTransaction('era-transaction-reread-confirmed', {
          transactionId, reason, operations: effectiveOperations, vars: reread.latestVariables,
          stat: reread.latestVariables?.stat_data,
          confirmation: { message_id: reread.latestMessage?.message_id ?? null },
        });
        markDone(signature);
        clearEvidence();
        return { status: 'confirmed' };
      }

      if (reread.messageWritten) {
        releasePending(signature);
        unconfirmedSignatures.set(signature, context.chatId);
        logWarning(`ERA 事务块已写入但 manual_sync 后仍未确认最终变量，保留短期去重: ${reason}`);
      } else {
        releasePending(signature);
        unconfirmedSignatures.set(signature, context.chatId);
        logWarning(`ERA 事务回读未确认消息块或最终变量，禁止本次调用自动重发: ${reason}`);
      }
      return { status: 'unconfirmed' };
    } catch (recoveryError) {
      releasePending(signature);
      unconfirmedSignatures.set(signature, context.chatId);
      logWarning(`ERA 事务回读中断，结果未确认: ${reason}`, recoveryError);
      return { status: 'unconfirmed' };
    }
  }
}

export async function writeEraTransaction(operations, reason = 'era-transaction', options = {}) {
  const result = await writeEraTransactionResult(operations, reason, options);
  return result.status === 'confirmed' || result.status === 'no-change';
}

export async function writeDirectChatVariablesResult(action, payload, reason = 'direct-chat-write') {
  const assertContext = captureWriteGuard();
  if (!['insert', 'update', 'delete', 'assign'].includes(action) || !isPlainObject(payload)) {
    return { status: 'invalid' };
  }
  const currentVariables = await getVariables({ type: 'chat' });
  assertContext();
  const context = getTransactionContext();
  const makeSignature = value => `direct:${stableStringify(value)}:${action}:${stableStringify(payload)}`;
  const signature = makeSignature(context);
  if (context.mk === null) assertContext.onFirstMk = mk => { if (!initialMkBindings.has(signature)) initialMkBindings.set(signature, mk); };
  const trackedSignature = findTrackedSignature(signature, makeSignature({ ...context, mk: null }), context.mk);
  const currentStat = currentVariables?.stat_data || {};
  const beforeStat = cloneJson(currentStat);
  const beforeMessageText = getCurrentMessageTextOrNull();
  const effectivePatch = buildEffectivePatch(action, currentStat, payload);

  if (!effectivePatch) {
    if (action !== 'delete' && !objectContainsPatch(currentStat, payload)) return { status: 'invalid' };
    unconfirmedSignatures.delete(trackedSignature);
    log(`跳过空 ${action} 直接写入: ${reason}`);
    return { status: 'no-change' };
  }

  if (isDuplicateSignature(trackedSignature) || unconfirmedSignatures.has(trackedSignature)) {
    log(`跳过重复 ${action} 直接写入: ${reason}`);
    return { status: pendingSignatures.has(trackedSignature) ? 'duplicate-in-flight' : unconfirmedSignatures.has(trackedSignature) ? 'unconfirmed' : 'duplicate-confirmed' };
  }
  if (!hasUnconfirmedCapacity(context.chatId)) {
    logWarning(`未确认写入过多，暂停新的直接写入: ${reason}`);
    return { status: 'unconfirmed' };
  }

  markPending(signature, context.chatId);
  try {
    assertContext();
    await writeDirectChatTransaction(
      variables => {
        assertContext();
        const nextVariables = variables || {};
        if (!isPlainObject(nextVariables.stat_data)) {
          nextVariables.stat_data = {};
        }
        applyPatchToStat(nextVariables.stat_data, action, effectivePatch);
        return nextVariables;
      },
      reason,
      {
        source: 'event-script',
        operation: action,
        refreshHint: 'event-state',
        assertContext,
      },
    );

    assertContext();

    log(`直接写入完成: ${reason}`);
    markDone(signature);
    return { status: 'confirmed' };
  } catch (error) {
    if (error?.eraWriteNotApplied === true) {
      try {
        assertContext();
        const latestVariables = await getVariables({ type: 'chat' });
        assertContext();
        const latestMessageText = getCurrentMessageTextOrNull();
        if (beforeMessageText !== null && deepEqual(latestVariables?.stat_data || {}, beforeStat) && latestMessageText === beforeMessageText) {
          releasePending(signature);
          logWarning(`直接写入明确未执行且回读无变化，可手动重试: ${reason}`, error);
          return { status: 'failed' };
        }
      } catch {
        // 不能确认原上下文和现场时保留未确认状态。
      }
    }
    unconfirmedSignatures.set(signature, context.chatId);
    releasePending(signature);
    logWarning(`直接写入失败: ${reason}`, error);
    return { status: 'unconfirmed' };
  }
}

export async function writeDirectChatVariables(action, payload, reason = 'direct-chat-write') {
  const result = await writeDirectChatVariablesResult(action, payload, reason);
  return result.status === 'confirmed';
}

export const writeDirectInsert = (payload, reason) => writeDirectChatVariables('insert', payload, reason);
export const writeDirectUpdate = (payload, reason) => writeDirectChatVariables('update', payload, reason);
export const writeDirectDelete = (payload, reason) => writeDirectChatVariables('delete', payload, reason);
export const writeDirectAssign = (payload, reason) => writeDirectChatVariables('assign', payload, reason);

export async function writeEraCommand(command, payload, reason = command, options = {}) {
  const signature = `era:${command}:${stableStringify(payload)}`;
  if (isDuplicateSignature(signature)) {
    log(`跳过重复 ERA 写入: ${reason}`);
    return false;
  }

  markPending(signature, getTransactionContext().chatId);
  try {
    const operation =
      command === 'era:insertByObject'
        ? 'insert'
        : command === 'era:updateByObject'
          ? 'update'
          : command === 'era:deleteByObject' || command === 'era:deleteByPath'
            ? 'delete'
            : 'replace';
    await emitEraVariableWriteAndWait({
      source: 'event-script',
      operation,
      reason,
      eventName: command,
      detail: payload,
      timeoutMs: options.timeoutMs ?? 10000,
      timeoutMessage: options.timeoutMessage ?? `ERA ${command} 写入完成信号超时: ${reason}`,
      expectedMessageId: options.expectedMessageId,
      expectedAction: options.expectedAction,
    });
    return true;
  } finally {
    markDone(signature);
  }
}

export const writeEraInsert = (payload, reason) => writeEraCommand('era:insertByObject', payload, reason);
export const writeEraUpdate = (payload, reason) => writeEraCommand('era:updateByObject', payload, reason);
export const writeEraDelete = (payload, reason) => writeEraCommand('era:deleteByObject', payload, reason);
