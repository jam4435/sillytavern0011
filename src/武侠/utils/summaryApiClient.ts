import {
  DEFAULT_SUMMARY_API_CONFIG,
  type SummaryApiConfig,
  type SummaryApiMode,
  type SummarySettings,
} from './settingsManager';
import { parseRetryAfterMs, type HttpStatusError } from './rateLimitRetry';

const CUSTOM_GENERATE_URL = '/api/backends/chat-completions/generate';
const STATUS_URL = '/api/backends/chat-completions/status';
const DEFAULT_TIMEOUT_MS = 360000;
const DEFAULT_CUSTOM_MAX_TOKENS = 16384;
const CUSTOM_MAX_TOKENS_FALLBACKS = [DEFAULT_CUSTOM_MAX_TOKENS, 8192, 4096] as const;

interface SummaryRequestOptions {
  prompt: string;
  settings: SummarySettings;
  timeoutMs?: number;
}

export interface ConfiguredTextRequestSettings {
  apiMode: SummaryApiMode;
  apiConfig: SummaryApiConfig;
  stream?: boolean;
}

export interface ConfiguredTextRequestOptions {
  prompt: string;
  settings: ConfiguredTextRequestSettings;
  timeoutMs?: number;
  shouldStream?: boolean;
  generationIdPrefix?: string;
  skipWorldInfoAndAuthorNote?: boolean;
}

export type ConfiguredTextTarget = 'summary' | 'variable';

interface SummaryCustomApi {
  apiurl?: string;
  key?: string;
  model?: string;
  source?: string;
}

interface SillyTavernApiLike {
  getRequestHeaders: () => Record<string, string>;
}

type GenerateRawConfigWithContextGuards = GenerateRawConfig & {
  skipWIAN?: boolean;
};

interface StatusRequestAttempt {
  label: string;
  body: Record<string, string>;
}

function buildGenerationId(prefix = 'wuxia-summary'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeModelName(model: string | undefined): string {
  return typeof model === 'string' ? model.replace(/^models\//, '').trim() : '';
}

function normalizeSource(source: string | undefined): string {
  return (source || 'openai').trim() || 'openai';
}

function isCustomSource(source: string | undefined): boolean {
  return normalizeSource(source) === 'custom';
}

function getGenerateRawFn(): typeof generateRaw | null {
  return typeof generateRaw === 'function' ? generateRaw : null;
}

function getStopGenerationByIdFn(): typeof stopGenerationById | null {
  return typeof stopGenerationById === 'function' ? stopGenerationById : null;
}

function getSillyTavernApi(): SillyTavernApiLike | null {
  const parentWindow = typeof window.parent !== 'undefined'
    ? (window.parent as Window & { SillyTavern?: SillyTavernApiLike })
    : null;
  const localSillyTavern = typeof SillyTavern !== 'undefined'
    ? (SillyTavern as SillyTavernApiLike)
    : null;

  return localSillyTavern || parentWindow?.SillyTavern || null;
}

interface ChatCompletionPayloadLike {
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      thought?: unknown;
    };
    message?: {
      content?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      thought?: unknown;
    };
    text?: unknown;
    finish_reason?: unknown;
  }>;
  content?: unknown;
  error?: unknown;
  usage?: {
    completion_tokens?: unknown;
    completion_tokens_details?: {
      reasoning_tokens?: unknown;
    };
  };
}

function extractTextFromContentField(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const item = part as { text?: unknown; content?: unknown };
          if (typeof item.text === 'string') return item.text;
          if (typeof item.content === 'string') return item.content;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function formatEmbeddedApiError(errorValue: unknown): { message: string; status?: number } | null {
  if (!errorValue) {
    return null;
  }
  if (typeof errorValue === 'string') {
    const trimmed = errorValue.trim();
    return trimmed ? { message: trimmed } : null;
  }
  if (typeof errorValue === 'object') {
    const err = errorValue as {
      message?: unknown;
      code?: unknown;
      type?: unknown;
      status?: unknown;
    };
    const parts: string[] = [];
    if (typeof err.message === 'string' && err.message.trim()) {
      parts.push(err.message.trim());
    }
    if (typeof err.type === 'string' && err.type.trim()) {
      parts.push(`type=${err.type.trim()}`);
    }
    if ((typeof err.code === 'string' || typeof err.code === 'number') && String(err.code).trim()) {
      parts.push(`code=${String(err.code).trim()}`);
    }
    const rawStatus = err.status ?? err.code;
    const numericStatus = typeof rawStatus === 'number'
      ? rawStatus
      : typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus.trim())
        ? Number(rawStatus.trim())
        : undefined;
    if (parts.length > 0) {
      return { message: parts.join('；'), status: numericStatus };
    }
    try {
      const serialized = JSON.stringify(errorValue);
      if (serialized && serialized !== '{}') {
        return { message: serialized.slice(0, 180), status: numericStatus };
      }
    } catch {
      // Ignore serialization errors.
    }
  }
  return null;
}

function hasNonEmptyReasoningText(target: {
  reasoning_content?: unknown;
  reasoning?: unknown;
  thought?: unknown;
} | undefined): boolean {
  if (!target) return false;
  return [target.reasoning_content, target.reasoning, target.thought].some(
    field => typeof field === 'string' && field.trim().length > 0,
  );
}

function formatRawResponsePreview(rawText: string): string {
  const compact = rawText
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  return compact.length <= 180 ? compact : `${compact.slice(0, 180)}…`;
}

function parseStreamingLines(rawText: string): {
  content: string;
  finishReason: string;
  hasReasoning: boolean;
  embeddedError: { message: string; status?: number } | null;
  completionTokens?: number;
  reasoningTokens?: number;
} {
  let content = '';
  let finishReason = '';
  let hasReasoning = false;
  let embeddedError: { message: string; status?: number } | null = null;
  let completionTokens: number | undefined;
  let reasoningTokens: number | undefined;

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) {
      continue;
    }

    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') {
      continue;
    }

    try {
      const parsed = JSON.parse(payload) as ChatCompletionPayloadLike;
      if (!embeddedError && parsed.error) {
        embeddedError = formatEmbeddedApiError(parsed.error);
      }
      const choice = parsed.choices?.[0];
      if (choice) {
        content += extractTextFromContentField(choice.delta?.content)
          || extractTextFromContentField(choice.message?.content)
          || (typeof choice.text === 'string' ? choice.text : '');
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
          finishReason = choice.finish_reason.trim();
        }
        if (hasNonEmptyReasoningText(choice.delta) || hasNonEmptyReasoningText(choice.message)) {
          hasReasoning = true;
        }
      } else if (typeof parsed.content === 'string') {
        content += parsed.content;
      }
      if (typeof parsed.usage?.completion_tokens === 'number') {
        completionTokens = parsed.usage.completion_tokens;
      }
      if (typeof parsed.usage?.completion_tokens_details?.reasoning_tokens === 'number') {
        reasoningTokens = parsed.usage.completion_tokens_details.reasoning_tokens;
        if (reasoningTokens > 0) {
          hasReasoning = true;
        }
      }
    } catch {
      // Ignore malformed SSE chunks and continue inspecting remaining lines.
    }
  }

  return {
    content: content.trim(),
    finishReason,
    hasReasoning,
    embeddedError,
    completionTokens,
    reasoningTokens,
  };
}

export function extractResponseContent(rawText: string, parsedData: unknown): string {
  const data = parsedData && typeof parsedData === 'object'
    ? parsedData as ChatCompletionPayloadLike
    : null;

  const choice = data?.choices?.[0];
  const messageContent = extractTextFromContentField(choice?.message?.content).trim();
  if (messageContent) {
    return messageContent;
  }
  if (typeof choice?.text === 'string' && choice.text.trim()) {
    return choice.text.trim();
  }
  if (typeof data?.content === 'string' && data.content.trim()) {
    return data.content.trim();
  }

  const streamed = parseStreamingLines(rawText);
  if (streamed.content) {
    return streamed.content;
  }

  const embeddedError = formatEmbeddedApiError(data?.error) || streamed.embeddedError;
  if (embeddedError) {
    const apiError = new Error(`API 返回错误：${embeddedError.message}`) as HttpStatusError;
    if (embeddedError.status !== undefined) {
      apiError.status = embeddedError.status;
    }
    throw apiError;
  }

  const finishReason = (
    typeof choice?.finish_reason === 'string' && choice.finish_reason.trim()
      ? choice.finish_reason.trim()
      : streamed.finishReason
  );
  const completionTokens = typeof data?.usage?.completion_tokens === 'number'
    ? data.usage.completion_tokens
    : streamed.completionTokens;
  const reasoningTokens = typeof data?.usage?.completion_tokens_details?.reasoning_tokens === 'number'
    ? data.usage.completion_tokens_details.reasoning_tokens
    : streamed.reasoningTokens;
  const hasReasoning = hasNonEmptyReasoningText(choice?.message)
    || hasNonEmptyReasoningText(choice?.delta)
    || streamed.hasReasoning
    || (typeof reasoningTokens === 'number' && reasoningTokens > 0);

  const tokenParts: string[] = [];
  if (typeof completionTokens === 'number') {
    tokenParts.push(`completion_tokens=${completionTokens}`);
  }
  if (typeof reasoningTokens === 'number') {
    tokenParts.push(`reasoning_tokens=${reasoningTokens}`);
  }
  const tokenDetail = tokenParts.length > 0 ? `，${tokenParts.join('，')}` : '';

  if (finishReason === 'length') {
    const reasonHint = hasReasoning
      ? '推理过程耗尽输出额度'
      : '输出达到 max_tokens 上限，可能被推理/思考过程耗尽额度';
    throw new Error(`API 返回内容为空（finish_reason=length，${reasonHint}${tokenDetail}）`);
  }

  if (/content_filter|safety|recitation|prohibited/i.test(finishReason)) {
    throw new Error(`API 返回内容为空（finish_reason=${finishReason}，响应可能被内容安全策略拦截）`);
  }

  if (hasReasoning) {
    const finishPart = finishReason ? `，finish_reason=${finishReason}` : '';
    throw new Error(`API 返回内容为空（模型仅返回了推理内容，未输出正文${finishPart}${tokenDetail}）`);
  }

  if (!rawText.trim()) {
    throw new Error('API 返回内容为空（HTTP 200 但响应体为空）');
  }

  const diagnosticParts: string[] = [];
  if (finishReason) {
    diagnosticParts.push(`finish_reason=${finishReason}`);
  }
  if (Array.isArray(data?.choices)) {
    diagnosticParts.push(`choices=${data.choices.length}`);
  }
  if (tokenParts.length > 0) {
    diagnosticParts.push(...tokenParts);
  }
  const preview = formatRawResponsePreview(rawText);
  if (preview) {
    diagnosticParts.push(`响应预览：${preview}`);
  }

  throw new Error(
    diagnosticParts.length > 0
      ? `API 返回内容为空（${diagnosticParts.join('；')}）`
      : 'API 返回内容为空',
  );
}

function extractTextResponse(response: string | GenerateToolCallResult): string {
  if (typeof response === 'string' && response.trim()) {
    return response.trim();
  }
  throw new Error('AI 返回为空或不是文本内容');
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const maybeError = error as { name?: string; message?: string };
  return maybeError.name === 'AbortError' || /aborted|abort/i.test(maybeError.message || '');
}

export function validateSummaryApiConfig(
  apiConfig: SummaryApiConfig,
  { requireModel = true }: { requireModel?: boolean } = {},
): string {
  if (!apiConfig.key.trim()) {
    return '覆盖 API 配置时必须填写 API Key。';
  }
  if (requireModel && !apiConfig.model.trim()) {
    return '覆盖 API 配置时必须填写 Model。';
  }
  if (isCustomSource(apiConfig.source) && !apiConfig.apiurl.trim()) {
    return '自定义 OpenAI 兼容渠道必须填写 API URL。';
  }
  return '';
}

export function resolveConfiguredTextSettings(
  settings: SummarySettings,
  target: ConfiguredTextTarget,
): ConfiguredTextRequestSettings {
  const selection = target === 'summary'
    ? settings.summaryApiSelection
    : settings.variableApiSelection;

  if (selection.type === 'profile') {
    const profile = settings.apiProfiles.find(item => item.id === selection.profileId);
    if (profile) {
      return {
        apiMode: 'custom',
        apiConfig: { ...profile.apiConfig },
        stream: settings.stream,
      };
    }
  }

  return {
    apiMode: 'preset',
    apiConfig: { ...DEFAULT_SUMMARY_API_CONFIG },
    stream: settings.stream,
  };
}

function buildGenerateRawConfig({
  prompt,
  generationId,
  customApi,
  shouldStream,
  skipWorldInfoAndAuthorNote,
}: {
  prompt: string;
  generationId: string;
  customApi: SummaryCustomApi | null;
  shouldStream: boolean;
  skipWorldInfoAndAuthorNote: boolean;
}): GenerateRawConfig {
  const config: GenerateRawConfigWithContextGuards = {
    generation_id: generationId,
    should_silence: true,
    should_stream: shouldStream,
    ordered_prompts: [
      {
        role: 'user',
        content: prompt,
      },
    ],
    overrides: {
      world_info_before: '',
      world_info_after: '',
      persona_description: '',
      char_description: '',
      char_personality: '',
      scenario: '',
      dialogue_examples: '',
      chat_history: {
        with_depth_entries: false,
        author_note: '',
        prompts: [],
      },
    },
    max_chat_history: 0,
  };

  if (skipWorldInfoAndAuthorNote) {
    config.skipWIAN = true;
  }

  if (customApi) {
    config.custom_api = customApi;
  }

  return config;
}

function installSkipWIANHooks(enabled: boolean): () => void {
  if (
    !enabled
    || typeof eventOn !== 'function'
    || typeof tavern_events === 'undefined'
  ) {
    return () => {};
  }

  const eventOnAny = eventOn as unknown as (
    eventType: string,
    listener: (...args: unknown[]) => void,
  ) => EventOnReturn;
  const unsubs: EventOnReturn[] = [];
  const applySkipWIAN = (_generationType: unknown, option?: unknown) => {
    if (!option || typeof option !== 'object') {
      return;
    }
    (option as { skipWIAN?: boolean }).skipWIAN = true;
  };

  for (const eventType of [
    tavern_events.GENERATION_STARTED,
    tavern_events.GENERATION_AFTER_COMMANDS,
  ]) {
    if (typeof eventType === 'string' && eventType) {
      unsubs.push(eventOnAny(eventType, applySkipWIAN));
    }
  }

  return () => {
    for (const unsub of unsubs) {
      try {
        unsub.stop();
      } catch {
        // Ignore cleanup failures from the host event bus.
      }
    }
  };
}

function isMaxTokensLimitError(status: number, message: string): boolean {
  return status === 400 && /max_tokens|max_completion_tokens|maximum.*token/i.test(message);
}

function buildCustomGenerateBody({
  prompt,
  apiConfig,
  shouldStream,
  maxTokens = DEFAULT_CUSTOM_MAX_TOKENS,
}: {
  prompt: string;
  apiConfig: SummaryApiConfig;
  shouldStream: boolean;
  maxTokens?: number;
}): Record<string, unknown> {
  return {
    messages: [
      {
        role: 'user',
        content: prompt,
      },
    ],
    model: normalizeModelName(apiConfig.model),
    max_tokens: maxTokens,
    temperature: 0.7,
    top_p: 0.95,
    stream: shouldStream,
    chat_completion_source: 'custom',
    group_names: [],
    include_reasoning: false,
    enable_web_search: false,
    request_images: false,
    custom_prompt_post_processing: 'strict',
    reverse_proxy: apiConfig.apiurl,
    proxy_password: '',
    custom_url: apiConfig.apiurl,
    custom_include_headers: apiConfig.key ? `Authorization: Bearer ${apiConfig.key}` : '',
  };
}

async function requestCustomChatCompletion({
  prompt,
  apiConfig,
  shouldStream,
  timeoutMs,
}: {
  prompt: string;
  apiConfig: SummaryApiConfig;
  shouldStream: boolean;
  timeoutMs: number;
}): Promise<string> {
  const stApi = getSillyTavernApi();
  if (!stApi || typeof stApi.getRequestHeaders !== 'function') {
    throw new Error('当前环境没有可用的 SillyTavern.getRequestHeaders()');
  }

  const controller = new AbortController();
  const timeoutHandle = window.setTimeout(() => controller.abort('timeout'), timeoutMs);

  try {
    for (let attemptIndex = 0; attemptIndex < CUSTOM_MAX_TOKENS_FALLBACKS.length; attemptIndex += 1) {
      const maxTokens = CUSTOM_MAX_TOKENS_FALLBACKS[attemptIndex];
      const response = await fetch(CUSTOM_GENERATE_URL, {
        method: 'POST',
        headers: { ...stApi.getRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCustomGenerateBody({ prompt, apiConfig, shouldStream, maxTokens })),
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (!response.ok) {
        const message = rawText.trim() || response.statusText || `HTTP ${response.status}`;
        if (
          attemptIndex < CUSTOM_MAX_TOKENS_FALLBACKS.length - 1
          && isMaxTokensLimitError(response.status, message)
        ) {
          continue;
        }
        const httpError = new Error(message) as HttpStatusError;
        httpError.status = response.status;
        const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
        if (retryAfterMs !== null) {
          httpError.retryAfterMs = retryAfterMs;
        }
        throw httpError;
      }

      let parsedData: unknown = null;
      try {
        parsedData = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsedData = null;
      }

      const content = extractResponseContent(rawText, parsedData);
      if (!content) {
        throw new Error('API 返回内容为空');
      }
      return content;
    }

    throw new Error('API 返回内容为空');
  } catch (error) {
    if (isAbortError(error)) {
      if (controller.signal.reason === 'timeout') {
        throw new Error(`AI 请求超时（${Math.ceil(timeoutMs / 1000)}s）`);
      }
      throw new Error('已停止生成');
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutHandle);
  }
}

function resolveConfiguredCustomApi(settings: ConfiguredTextRequestSettings): SummaryCustomApi | null {
  if (settings.apiMode !== 'custom') {
    return null;
  }

  const apiConfig = settings.apiConfig;
  const validationMessage = validateSummaryApiConfig(apiConfig, { requireModel: true });
  if (validationMessage) {
    throw new Error(validationMessage);
  }

  const source = normalizeSource(apiConfig.source);
  const model = normalizeModelName(apiConfig.model);
  if (isCustomSource(source)) {
    return {
      apiurl: apiConfig.apiurl.trim(),
      key: apiConfig.key.trim(),
      model,
      source: 'custom',
    };
  }

  return {
    key: apiConfig.key.trim(),
    model,
    source,
  };
}

export async function requestConfiguredText({
  prompt,
  settings,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  shouldStream = Boolean(settings.stream),
  generationIdPrefix = 'wuxia-summary',
  skipWorldInfoAndAuthorNote = false,
}: ConfiguredTextRequestOptions): Promise<string> {
  const customApi = resolveConfiguredCustomApi(settings);

  if (customApi?.source === 'custom') {
    return requestCustomChatCompletion({
      prompt,
      apiConfig: settings.apiConfig,
      shouldStream,
      timeoutMs,
    });
  }

  const invoke = getGenerateRawFn();
  if (typeof invoke !== 'function') {
    throw new Error('当前环境没有可用的 generateRaw()');
  }

  const generationId = buildGenerationId(generationIdPrefix);
  const stopGeneration = getStopGenerationByIdFn();
  const removeSkipWIANHooks = installSkipWIANHooks(skipWorldInfoAndAuthorNote);
  let timeoutHandle: number | null = null;

  try {
    const response = await Promise.race([
      Promise.resolve(invoke(buildGenerateRawConfig({
        prompt,
        generationId,
        customApi,
        shouldStream,
        skipWorldInfoAndAuthorNote,
      }))),
      new Promise<never>((_, reject) => {
        timeoutHandle = window.setTimeout(() => {
          stopGeneration?.(generationId);
          reject(new Error(`AI 请求超时（${Math.ceil(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }),
    ]);

    return extractTextResponse(response);
  } finally {
    removeSkipWIANHooks();
    if (timeoutHandle !== null) {
      window.clearTimeout(timeoutHandle);
    }
  }
}

export async function requestSummaryText({
  prompt,
  settings,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: SummaryRequestOptions): Promise<string> {
  const requestSettings = resolveConfiguredTextSettings(settings, 'summary');
  return requestConfiguredText({
    prompt,
    settings: requestSettings,
    timeoutMs,
    shouldStream: requestSettings.stream,
    generationIdPrefix: 'wuxia-summary',
  });
}

function parseModelListPayload(data: unknown): string[] {
  const payload = data && typeof data === 'object' && !Array.isArray(data)
    ? data as { models?: unknown[]; data?: unknown[] }
    : null;
  const modelsList = Array.isArray(data)
    ? data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload?.data)
        ? payload.data
        : [];

  return modelsList
    .map(model => {
      if (typeof model === 'string') {
        return model;
      }
      const item = model as { id?: string; name?: string; model?: string } | null;
      return item?.id || item?.name || item?.model || '';
    })
    .filter(Boolean);
}

function buildStatusApiRequestBodies(apiConfig: SummaryApiConfig): StatusRequestAttempt[] {
  const source = normalizeSource(apiConfig.source);
  if (isCustomSource(source)) {
    return [
      {
        label: 'custom-status',
        body: {
          reverse_proxy: apiConfig.apiurl,
          proxy_password: '',
          chat_completion_source: 'custom',
          custom_url: apiConfig.apiurl,
          custom_include_headers: apiConfig.key ? `Authorization: Bearer ${apiConfig.key}` : '',
        },
      },
    ];
  }

  return [
    {
      label: 'official-status-minimal',
      body: {
        chat_completion_source: source,
      },
    },
    {
      label: 'official-status-with-credentials',
      body: {
        chat_completion_source: source,
        source,
        model: apiConfig.model || '',
        key: apiConfig.key || '',
        api_key: apiConfig.key || '',
      },
    },
  ];
}

async function loadModelListViaStatusApi(apiConfig: SummaryApiConfig): Promise<string[]> {
  const stApi = getSillyTavernApi();
  if (!stApi || typeof stApi.getRequestHeaders !== 'function') {
    throw new Error('当前环境没有可用的 SillyTavern.getRequestHeaders()');
  }

  const attempts = buildStatusApiRequestBodies(apiConfig);
  const errors: string[] = [];

  for (const attempt of attempts) {
    const response = await fetch(STATUS_URL, {
      method: 'POST',
      headers: { ...stApi.getRequestHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(attempt.body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      errors.push(`${attempt.label}: ${response.status} ${response.statusText} ${errorText}`.trim());
      continue;
    }

    const models = parseModelListPayload(await response.json());
    if (models.length > 0) {
      return models;
    }

    errors.push(`${attempt.label}: 状态接口未返回可解析模型列表`);
  }

  throw new Error(errors.join(' | ') || '状态接口未返回可用模型列表。');
}

export async function loadSummaryModelList(apiConfig: SummaryApiConfig): Promise<string[]> {
  const validationMessage = validateSummaryApiConfig(apiConfig, { requireModel: false });
  if (validationMessage) {
    throw new Error(validationMessage);
  }

  const source = normalizeSource(apiConfig.source);
  const modelListConfig: { apiurl: string; key?: string; source?: string } = {
    apiurl: isCustomSource(source) ? apiConfig.apiurl.trim() : '',
    key: apiConfig.key.trim(),
    source: isCustomSource(source) ? 'openai' : source,
  };

  if (typeof getModelList === 'function') {
    const rawResult = await getModelList(modelListConfig);
    const models = parseModelListPayload(rawResult);
    if (models.length > 0) {
      return models;
    }
  }

  return loadModelListViaStatusApi(apiConfig);
}
