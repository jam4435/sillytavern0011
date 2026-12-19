import { afterEach, describe, expect, it, vi } from 'vitest';
import * as writeHelper from './era-write-helper.js';
import {
  cleanupFrontendEventClueArchiveByState,
  cleanupFollowupCluesForActiveParticipation,
  playerJoinsEvents,
  normalizeCharacterDeltaForEvent,
  resolveEventSettlementGameTime,
} from './era-event-operations.js';

describe('strict event operation confirmation', () => {
  const eventName = '射雕第七回02-初遇黄蓉';
  const strict = { requireConfirmedSettlement: true };
  afterEach(() => vi.restoreAllMocks());

  it('propagates a failed participation write while retaining the legacy result', async () => {
    vi.mocked(globalThis.getVariables).mockResolvedValue({ stat_data: { 参与事件: {} } } as never);
    vi.spyOn(writeHelper, 'writeEraTransaction').mockResolvedValue(false);
    const definitions = { [eventName]: {} };
    await expect(playerJoinsEvents([eventName], definitions, strict)).rejects.toThrow('未确认');
    await expect(playerJoinsEvents([eventName], definitions)).resolves.toEqual([]);
  });

  it('accepts an already existing participation without another transaction', async () => {
    vi.mocked(globalThis.getVariables).mockResolvedValue({ stat_data: { 参与事件: { [eventName]: { 描述: '已有', 结局: '', insert: {}, update: {}, delete: {} } } } } as never);
    const write = vi.spyOn(writeHelper, 'writeEraTransaction');
    await expect(playerJoinsEvents([eventName], { [eventName]: {} }, strict)).resolves.toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a partial participation write after an acknowledged transaction', async () => {
    vi.mocked(globalThis.getVariables).mockResolvedValue({ stat_data: { 参与事件: {} } } as never);
    vi.spyOn(writeHelper, 'writeEraTransaction').mockResolvedValue(true);
    await expect(playerJoinsEvents([eventName], { [eventName]: {} }, strict)).rejects.toThrow('回读');
  });

  it('does not claim a frontend clue was deleted on false or incomplete write', async () => {
    vi.mocked(globalThis.getVariables).mockResolvedValue({ stat_data: {
      前端变量: { 事件线索档案: { [eventName]: {} } }, 事件系统: { 已完成事件: { [eventName]: 0 } },
    } } as never);
    const write = vi.spyOn(writeHelper, 'writeEraTransaction').mockResolvedValue(false);
    await expect(cleanupFrontendEventClueArchiveByState('test', strict)).rejects.toThrow('未确认');
    await expect(cleanupFrontendEventClueArchiveByState('test')).resolves.toBe(0);
    write.mockResolvedValue(true);
    await expect(cleanupFrontendEventClueArchiveByState('test', strict)).rejects.toThrow('回读');
  });

  it('rejects a failed followup cleanup before counters can be processed', async () => {
    const source = '射雕第七回01-前情';
    const definitions = { [source]: { 后续事件: { [eventName]: '线索' } }, [eventName]: {} };
    vi.mocked(globalThis.getVariables).mockResolvedValue({ stat_data: {
      参与事件: { [eventName]: {} }, 后续事件线索: { [eventName]: '线索' }, 后续事件线索计数: { [eventName]: 3 },
    } } as never);
    vi.spyOn(writeHelper, 'writeEraTransaction').mockResolvedValue(false);
    await expect(cleanupFollowupCluesForActiveParticipation(definitions, 'test', strict)).rejects.toThrow('未确认');
  });
});

describe('event biography date prefixes', () => {
  const eventName = '射雕第七回02-初遇黄蓉';
  const characterPatch = {
    人物经历: {
      新经历: '初遇钟灵并卷入无量山风波。',
      已有日期: '（1200.10.1）已经带有游戏内日期。',
    },
  };

  it('adds the game date to biography values without a date prefix and preserves existing dates', () => {
    const normalized = normalizeCharacterDeltaForEvent(
      characterPatch,
      eventName,
      { 年: 1200, 月: 11, 日: 1, 时: 9 },
    );
    const biography = normalized.人物经历 as Record<string, string>;

    expect(Object.values(biography)).toContain('（1200.11.1）初遇钟灵并卷入无量山风波。');
    expect(Object.values(biography)).toContain('（1200.10.1）已经带有游戏内日期。');
  });

  it('uses the legacy unknown-date marker when no usable game date is available', () => {
    const normalized = normalizeCharacterDeltaForEvent(characterPatch, eventName, undefined);
    const biography = normalized.人物经历 as Record<string, string>;

    expect(Object.values(biography)).toContain('（旧记录时间不详）初遇钟灵并卷入无量山风波。');
    expect(Object.values(biography)).toContain('（1200.10.1）已经带有游戏内日期。');
  });

  it('uses the event actual end date instead of a later world clock date', () => {
    const eventEndTime = { 年: 1202, 月: 3, 日: 15, 时: 13, 分: 30 };
    const gameTime = resolveEventSettlementGameTime(
      eventName,
      { 事件结束时间: { 年: 1202, 月: 3, 日: 15, 时: 13, 分: 30 } },
      {
        世界信息: { 时间: { 年: 1202, 月: 3, 日: 16, 时: 9 } },
        事件系统: { 进行中事件: { [eventName]: eventEndTime } },
      },
    );
    const normalized = normalizeCharacterDeltaForEvent(
      { 人物经历: { 新经历: '事件结算时追加的人物经历。' } },
      eventName,
      gameTime,
    );

    expect(gameTime).toEqual(eventEndTime);
    expect(normalized.人物经历).toEqual({
      新经历: '（1202.3.15）事件结算时追加的人物经历。',
    });
  });

  it('prefers the archived actual event date when the active event record is gone', () => {
    const archivedTime = { 年: 1202, 月: 3, 日: 15, 时: 13, 分: 30 };
    const gameTime = resolveEventSettlementGameTime(
      eventName,
      { 事件结束时间: { 年: 1202, 月: 3, 日: 14, 时: 13, 分: 30 } },
      {
        世界信息: { 时间: { 年: 1202, 月: 3, 日: 18, 时: 9 } },
        世界事件: { [eventName]: { 时间: archivedTime } },
      },
    );

    expect(gameTime).toEqual(archivedTime);
  });

  it('uses the event definition end date for historical events without an active record', () => {
    const plannedEndTime = { 年: 1202, 月: 3, 日: 15, 时: 13, 分: 30 };
    const gameTime = resolveEventSettlementGameTime(
      eventName,
      { 事件结束时间: plannedEndTime },
      { 世界信息: { 时间: { 年: 1202, 月: 3, 日: 18, 时: 9 } } },
    );

    expect(gameTime).toEqual(plannedEndTime);
  });

  it('falls back to the current world date only when the event has no end date', () => {
    const currentTime = { 年: 1202, 月: 3, 日: 18, 时: 9 };
    expect(resolveEventSettlementGameTime(eventName, {}, { 世界信息: { 时间: currentTime } }))
      .toEqual(currentTime);
  });

  it('can normalize a legacy multiline biography string', () => {
    const normalized = normalizeCharacterDeltaForEvent(
      { 人物经历: '第一条旧经历。\n（1200.10.1）第二条已有日期。' },
      eventName,
      { 年: 1200, 月: 11, 日: 2 },
    );

    expect(normalized.人物经历).toBe('（1200.11.2）第一条旧经历。\n（1200.10.1）第二条已有日期。');
  });
});
