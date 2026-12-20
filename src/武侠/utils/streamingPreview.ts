/**
 * 流式正文临时预览工具（零变量/存档/事件副作用）
 *
 * 只负责在主正文生成期间剥离未闭合的规划/思维/变量/摘要/选项标签，
 * 以节流方式向 UI 提供临时展示文本；正式回合提交与事件结算仍由完整落盘链承担。
 */

const HIDDEN_PAIRED_BLOCKS_REGEX =
  /<(card_thinking|thinking|thought|reasoning|VariableThink|VariableInsert|VariableEdit|VariableDelete|era_data|事件记录|summary|options?)\b[^>]*>[\s\S]*?<\/\1>/gi;

const TRAILING_UNCLOSED_HIDDEN_BLOCK_REGEX =
  /<(card_thinking|thinking|thought|reasoning|VariableThink|VariableInsert|VariableEdit|VariableDelete|era_data|事件记录|summary|options?)\b[^>]*>[\s\S]*$/i;

const TRAILING_INCOMPLETE_TAG_REGEX = /<\/?[a-zA-Z_\u4e00-\u9fa5][a-zA-Z0-9_\-\u4e00-\u9fa5]*$/;

export function sanitizeStreamingPreviewText(rawText: string): string {
  if (!rawText) return '';
  let text = rawText
    .replace(HIDDEN_PAIRED_BLOCKS_REGEX, '')
    .replace(TRAILING_UNCLOSED_HIDDEN_BLOCK_REGEX, '');

  const mainStartMatch = text.match(/<maintext\b[^>]*>/i);
  if (mainStartMatch && mainStartMatch.index !== undefined) {
    text = text.slice(mainStartMatch.index + mainStartMatch[0].length);
  }
  text = text
    .replace(/<\/maintext\s*>[\s\S]*$/i, '')
    .replace(TRAILING_INCOMPLETE_TAG_REGEX, '');

  return text.trim();
}

export interface StreamingPreviewSubscription {
  stop: () => void;
}

/**
 * 订阅酒馆 STREAM_TOKEN_RECEIVED 事件并以 80ms 节流推送临时预览文本。
 * 调用 stop() 时立即注销监听器并清空预览，保证绝不串台到下一回合或切换后的聊天。
 */
export function startStreamingPreviewSubscription(options: {
  onPreview: (previewText: string | null) => void;
  isStillValid: () => boolean;
  throttleMs?: number;
}): StreamingPreviewSubscription {
  const { onPreview, isStillValid, throttleMs = 80 } = options;
  const streamEventName = (typeof tavern_events !== 'undefined' && tavern_events?.STREAM_TOKEN_RECEIVED)
    ? tavern_events.STREAM_TOKEN_RECEIVED
    : null;

  if (!streamEventName || typeof eventOn !== 'function') {
    return { stop: () => onPreview(null) };
  }

  let stopped = false;
  let pendingRaw: string | null = null;
  let timerId: number | null = null;
  let lastPublished = '';

  const flush = () => {
    timerId = null;
    if (stopped || pendingRaw === null) return;
    if (!isStillValid()) {
      stop();
      return;
    }
    const cleaned = sanitizeStreamingPreviewText(pendingRaw);
    pendingRaw = null;
    if (cleaned && cleaned !== lastPublished) {
      lastPublished = cleaned;
      onPreview(cleaned);
    }
  };

  const listener = eventOn(streamEventName, (incoming: unknown) => {
    if (stopped) return;
    if (!isStillValid()) {
      stop();
      return;
    }
    const text = typeof incoming === 'string'
      ? incoming
      : typeof (incoming as { text?: unknown })?.text === 'string'
        ? String((incoming as { text: string }).text)
        : '';
    if (!text) return;
    pendingRaw = text;
    if (timerId === null) {
      timerId = window.setTimeout(flush, throttleMs);
    }
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    pendingRaw = null;
    try {
      listener?.stop?.();
    } catch {
      // ignore listener stop error
    }
    onPreview(null);
  };

  return { stop };
}
