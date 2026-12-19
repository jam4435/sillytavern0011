import { describe, expect, it, vi } from 'vitest';

import { GeneratedEventDataProvider } from './era-event-data-provider.js';
import { EVENT_RUNTIME_KEY_VERSION } from './era-utils.js';

function response(body: unknown) {
  return { ok: true, json: async () => body };
}

describe('GeneratedEventDataProvider', () => {
  it('resolves the default event-data directory from the provider module URL', async () => {
    const fetcher = vi.fn(async () =>
      response({ schemaVersion: 1, eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION, events: [], shards: [], checkpoints: [] }),
    );
    const provider = new GeneratedEventDataProvider({ fetcher });

    await provider.loadManifest();

    const requestedUrl = String(fetcher.mock.calls[0][0]);
    expect(new URL(requestedUrl).pathname).toMatch(/\/event-data\/manifest\.json$/);
    expect(requestedUrl).not.toMatch(/^\.\.?\//);
  });

  it('resolves a relative override from the provider module URL', async () => {
    const fetcher = vi.fn(async () =>
      response({ schemaVersion: 1, eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION, events: [], shards: [], checkpoints: [] }),
    );
    const provider = new GeneratedEventDataProvider({ baseUrl: '../custom-event-data', fetcher });

    await provider.loadManifest();

    const requestedUrl = String(fetcher.mock.calls[0][0]);
    expect(new URL(requestedUrl).pathname).toMatch(/\/custom-event-data\/manifest\.json$/);
    expect(requestedUrl).not.toMatch(/^\.\.?\//);
  });

  it('preserves an absolute CDN override', async () => {
    const fetcher = vi.fn(async () =>
      response({ schemaVersion: 1, eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION, events: [], shards: [], checkpoints: [] }),
    );
    const provider = new GeneratedEventDataProvider({ baseUrl: 'https://cdn.example.test/wuxia-events', fetcher });

    await provider.loadManifest();

    expect(fetcher).toHaveBeenCalledWith('https://cdn.example.test/wuxia-events/manifest.json', {
      signal: expect.any(AbortSignal),
      cache: 'no-cache',
    });
  });

  it('loads only requested shards and reuses the shard promise', async () => {
    const manifest = {
      schemaVersion: 1,
      eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION,
      events: [
        { runtimeKey: '事件一', shardId: 'shard-0001' },
        { runtimeKey: '事件二', shardId: 'shard-0002' },
      ],
      shards: [
        { id: 'shard-0001', file: 'shards/shard-0001.json' },
        { id: 'shard-0002', file: 'shards/shard-0002.json' },
      ],
      checkpoints: [],
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('manifest.json')) return response(manifest);
      if (url.endsWith('shard-0001.json')) return response({ definitions: { 事件一: { value: 1 } } });
      if (url.endsWith('shard-0002.json')) return response({ definitions: { 事件二: { value: 2 } } });
      throw new Error(`unexpected URL: ${url}`);
    });
    const provider = new GeneratedEventDataProvider({ baseUrl: 'https://example.test/event-data/', fetcher });

    await expect(provider.loadDefinitions(['事件二'])).resolves.toEqual({ 事件二: { value: 2 } });
    await expect(provider.loadDefinitions(['事件二'])).resolves.toEqual({ 事件二: { value: 2 } });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('shard-0001.json'))).toBe(false);
  });

  it('selects the latest checkpoint not after the requested time', async () => {
    const manifest = {
      schemaVersion: 1,
      eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION,
      events: [],
      shards: [],
      checkpoints: [
        { id: 'checkpoint-0001', file: 'checkpoints/checkpoint-0001.json', throughHour: 100 },
        { id: 'checkpoint-0002', file: 'checkpoints/checkpoint-0002.json', throughHour: 200 },
      ],
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('manifest.json')) return response(manifest);
      if (url.endsWith('checkpoint-0001.json'))
        return response({ id: 'checkpoint-0001', manifestRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION });
      if (url.endsWith('checkpoint-0002.json'))
        return response({ id: 'checkpoint-0002', manifestRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION });
      throw new Error(`unexpected URL: ${url}`);
    });
    const provider = new GeneratedEventDataProvider({ baseUrl: 'https://example.test/event-data/', fetcher });

    await expect(provider.loadCheckpointAtOrBefore(99)).resolves.toBeNull();
    await expect(provider.loadCheckpointAtOrBefore(199)).resolves.toEqual({
      id: 'checkpoint-0001',
      manifestRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION,
    });
    await expect(provider.loadCheckpointAtOrBefore(250)).resolves.toEqual({
      id: 'checkpoint-0002',
      manifestRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION,
    });
  });

  it('fails loudly when a production asset is missing', async () => {
    const provider = new GeneratedEventDataProvider({
      baseUrl: 'https://example.test/event-data/',
      fetcher: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    });
    await expect(provider.loadManifest()).rejects.toThrow('manifest.json');
  });

  it('rejects assets produced for another runtime-key version', async () => {
    const provider = new GeneratedEventDataProvider({
      fetcher: vi.fn(async () => response({ schemaVersion: 1, eventRuntimeKeyVersion: 2, events: [], shards: [] })),
    });
    await expect(provider.loadManifest()).rejects.toThrow('需要 3');
  });

  const catalog = {
    schemaVersion: 1, eventRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION,
    events: [{ runtimeKey: '甲', shardId: 'a' }], shards: [{ id: 'a' }],
    checkpoints: [{ id: 'c', file: 'c.json', throughHour: 1 }],
  };

  it.each(['manifest', 'shard', 'checkpoint'])('%s 合并并发，损坏后可重载且成功结果仍缓存', async kind => {
    const file = kind === 'manifest' ? 'manifest.json' : kind === 'shard' ? 'a.json' : 'c.json';
    const good = kind === 'manifest' ? catalog : kind === 'shard'
      ? { definitions: { 甲: { value: 1 } } } : { manifestRuntimeKeyVersion: EVENT_RUNTIME_KEY_VERSION };
    let count = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (!url.endsWith(file)) return response(catalog);
      return response(++count === 1 ? {} : good);
    });
    const provider = new GeneratedEventDataProvider({ fetcher });
    const load = () => kind === 'manifest' ? provider.loadManifest() : kind === 'shard'
      ? provider.loadDefinitions(['甲']) : provider.loadCheckpointAtOrBefore(1);
    const failures = await Promise.allSettled([load(), load()]);
    expect(failures.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(count).toBe(1);
    const [first, second] = await Promise.all([load(), load()]);
    expect(second).toEqual(first);
    expect(await load()).toEqual(first);
    expect(count).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(kind === 'manifest' ? 2 : 3);
  });

  it('旧请求失败不删除已替换的缓存', async () => {
    const provider = new GeneratedEventDataProvider({ fetcher: async () => response({}) });
    const old = provider.loadShard('a');
    const replacement = Promise.resolve({ 甲: {} });
    provider.shardPromises.set('a', replacement);
    await expect(old).rejects.toThrow('definitions');
    await expect(provider.loadShard('a')).resolves.toBe(await replacement);
  });

  it('缺少请求事件的分片可以修复后重新读取', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(catalog))
      .mockResolvedValueOnce(response({ definitions: {} }))
      .mockResolvedValueOnce(response({ definitions: { 甲: {} } }));
    const provider = new GeneratedEventDataProvider({ fetcher });
    await expect(provider.loadDefinitions(['甲'])).rejects.toThrow('缺少 甲');
    await expect(provider.loadDefinitions(['甲'])).resolves.toEqual({ 甲: {} });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('网络异常和 503 共享两次退避重试', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValue(response(catalog));
    const provider = new GeneratedEventDataProvider({ fetcher });
    const result = Promise.all([provider.loadManifest(), provider.loadManifest()]);
    await vi.advanceTimersByTimeAsync(599);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual([catalog, catalog]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('429 遵守 Retry-After，超预算立即停止，手动重试可恢复', async () => {
    vi.useFakeTimers();
    const limited = (seconds: string) => ({ ok: false, status: 429, headers: { get: () => seconds } });
    const fetcher = vi.fn().mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(limited('60'))
      .mockResolvedValue(response(catalog));
    const provider = new GeneratedEventDataProvider({ fetcher });
    const failure = expect(provider.loadManifest()).rejects.toThrow('429');
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    await expect(provider.loadManifest()).rejects.toThrow('限流');
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    await expect(provider.loadManifest()).resolves.toEqual(catalog);
  });

  it('挂起的响应体在总预算内终止，不残留定时器', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (_url: string, _options: { signal: AbortSignal }) =>
      ({ ok: true, json: () => new Promise(() => {}) }));
    const provider = new GeneratedEventDataProvider({ fetcher });
    const failure = expect(provider.loadManifest()).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(10000);
    await failure;
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.every(([, options]) => options.signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('404、JSON 语法错误和版本错误均不自动重试', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError('bad JSON'); } })
      .mockResolvedValueOnce(response({ ...catalog, eventRuntimeKeyVersion: -1 }));
    const provider = new GeneratedEventDataProvider({ fetcher });
    for (const message of ['404', 'bad JSON', '键版本']) {
      await expect(provider.loadManifest()).rejects.toThrow(message);
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
