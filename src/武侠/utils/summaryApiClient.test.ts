import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractResponseContent, requestConfiguredText } from './summaryApiClient';

describe('summaryApiClient HTTP 错误元数据与响应诊断', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('自定义 chat-completions 的 429 保留状态和 Retry-After，且不强制发送 reasoning_effort', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        get: vi.fn((name: string) => (name.toLowerCase() === 'retry-after' ? '3' : null)),
      },
      text: vi.fn(async () => '{"error":"limited"}'),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('SillyTavern', {
      getRequestHeaders: vi.fn(() => ({ 'X-Test': 'true' })),
    });

    const request = requestConfiguredText({
      prompt: '测试提示词',
      settings: {
        apiMode: 'custom',
        apiConfig: {
          source: 'custom',
          apiurl: 'https://example.test/v1',
          key: 'test-key',
          model: 'test-model',
        },
        stream: false,
      },
    });

    await expect(request).rejects.toMatchObject({
      message: '{"error":"limited"}',
      status: 429,
      retryAfterMs: 3000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestInit = fetchMock.mock.calls[0]?.[1] as { body?: string };
    const parsedBody = JSON.parse(requestInit.body || '{}') as Record<string, unknown>;
    expect(parsedBody).not.toHaveProperty('reasoning_effort');
    expect(parsedBody.max_tokens).toBe(16384);
  });

  it('上游因 max_tokens 超限返回 400 时自动降档重试', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: { get: vi.fn(() => null) },
        text: vi.fn(async () => '{"error":{"message":"max_tokens exceeds model limit 8192"}}'),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: vi.fn(() => null) },
        text: vi.fn(async () => '{"choices":[{"message":{"content":"{\\"阶段\\":\\"成功\\"}"}}]}'),
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('SillyTavern', {
      getRequestHeaders: vi.fn(() => ({ 'X-Test': 'true' })),
    });

    const result = await requestConfiguredText({
      prompt: '测试提示词',
      settings: {
        apiMode: 'custom',
        apiConfig: {
          source: 'custom',
          apiurl: 'https://example.test/v1',
          key: 'test-key',
          model: 'test-model',
        },
        stream: false,
      },
    });

    expect(result).toBe('{"阶段":"成功"}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse((fetchMock.mock.calls[0]?.[1] as { body?: string }).body || '{}');
    const secondBody = JSON.parse((fetchMock.mock.calls[1]?.[1] as { body?: string }).body || '{}');
    expect(firstBody.max_tokens).toBe(16384);
    expect(secondBody.max_tokens).toBe(8192);
  });

  it('extractResponseContent 在 finish_reason=length 且内容为空时给出明确诊断', () => {
    const payload = {
      choices: [{ message: { content: '', reasoning_content: '很长的思考过程' }, finish_reason: 'length' }],
      usage: { completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 4096 } },
    };
    expect(() => extractResponseContent(JSON.stringify(payload), payload)).toThrow(
      /finish_reason=length.*推理过程耗尽输出额度.*completion_tokens=4096.*reasoning_tokens=4096/,
    );
  });

  it('extractResponseContent 在 HTTP 200 返回嵌入式 error 时抛出错误并保留状态码', () => {
    const payload = { error: { message: 'rate limit exceeded', code: 429 } };
    let thrown: unknown;
    try {
      extractResponseContent(JSON.stringify(payload), payload);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      message: 'API 返回错误：rate limit exceeded；code=429',
      status: 429,
    });
  });

  it('extractResponseContent 识别内容安全拦截、仅推理内容与空响应体', () => {
    const safetyPayload = { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] };
    expect(() => extractResponseContent(JSON.stringify(safetyPayload), safetyPayload)).toThrow(
      /finish_reason=content_filter.*内容安全策略拦截/,
    );

    const reasoningOnly = { choices: [{ message: { content: '', reasoning_content: '内部思考' }, finish_reason: 'stop' }] };
    expect(() => extractResponseContent(JSON.stringify(reasoningOnly), reasoningOnly)).toThrow(
      /仅返回了推理内容，未输出正文/,
    );

    expect(() => extractResponseContent('', null)).toThrow(/HTTP 200 但响应体为空/);
  });

  it('extractResponseContent 支持 SSE 流式正文提取与流式错误诊断', () => {
    const sseOk = [
      'data: {"choices":[{"delta":{"content":"{\\"阶段\\":"}}]}',
      'data: {"choices":[{"delta":{"content":"\\"内容\\"}"}}]}',
      'data: [DONE]',
    ].join('\n');
    expect(extractResponseContent(sseOk, null)).toBe('{"阶段":"内容"}');

    const sseLengthEmpty = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
      'data: [DONE]',
    ].join('\n');
    expect(() => extractResponseContent(sseLengthEmpty, null)).toThrow(/finish_reason=length/);
  });
});
