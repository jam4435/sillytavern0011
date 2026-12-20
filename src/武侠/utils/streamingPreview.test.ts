import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeStreamingPreviewText, startStreamingPreviewSubscription } from './streamingPreview';

describe('streamingPreview', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).tavern_events;
    delete (globalThis as any).eventOn;
  });

  it('剥离闭合与未闭合的规划、思考、变量、摘要、事件记录及选项标签', () => {
    expect(sanitizeStreamingPreviewText('<card_thinking>01｜是｜审查中')).toBe('');
    expect(
      sanitizeStreamingPreviewText(
        '<card_thinking>01｜是｜ok</card_thinking><maintext>细雨打檐，墨逸轻叩茶杯。</maintext><option>A. 观雨',
      ),
    ).toBe('细雨打檐，墨逸轻叩茶杯。');
    expect(
      sanitizeStreamingPreviewText('<maintext>话音未落，剑光骤起<VariableEdit>{"user数据":'),
    ).toBe('话音未落，剑光骤起');
    expect(sanitizeStreamingPreviewText('<maintext>山风微凉</mai')).toBe('山风微凉');
  });

  it('按节流推送临时预览，并在切聊天或 stop 后立即停止并清空', () => {
    vi.useFakeTimers();
    let handler: ((incoming: unknown) => void) | null = null;
    const stopSpy = vi.fn();
    (globalThis as any).tavern_events = { STREAM_TOKEN_RECEIVED: 'stream_token_received' };
    (globalThis as any).eventOn = vi.fn((_ev: string, cb: (incoming: unknown) => void) => {
      handler = cb;
      return { stop: stopSpy };
    });

    let stillValid = true;
    const previews: Array<string | null> = [];
    const sub = startStreamingPreviewSubscription({
      onPreview: text => previews.push(text),
      isStillValid: () => stillValid,
      throttleMs: 50,
    });

    handler?.('<card_thinking>审查</card_thinking><maintext>第一句');
    handler?.('<card_thinking>审查</card_thinking><maintext>第一句，第二句');
    expect(previews).toEqual([]);
    vi.advanceTimersByTime(60);
    expect(previews).toEqual(['第一句，第二句']);

    stillValid = false;
    handler?.('<maintext>切聊后的迟到流');
    vi.advanceTimersByTime(60);
    expect(previews[previews.length - 1]).toBeNull();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    sub.stop();
  });
});
