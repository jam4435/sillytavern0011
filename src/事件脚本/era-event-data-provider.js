// Runtime provider for the generated event catalog.  The provider keeps the
// event definitions out of the webpack entry chunk and fetches only shards
// needed by the current lifecycle check.

// Webpack emits src/事件脚本/generated/event-data/* as a sibling directory
// next to the script entry (event-data/*). Consumers may override this URL
// for a CDN or an unpacked development directory.
import { EVENT_RUNTIME_KEY_VERSION } from '../shared/eventKey.js';
import { getManifestIndex } from './era-manifest-index.js';
import { wuxiaCalendarTimeToTotalHours } from '../shared/wuxiaCalendar.js';

const DEFAULT_EVENT_DATA_BASE_URL = './event-data/';
const MODULE_BASE_URL = new URL(/* webpackIgnore: true */ '.', import.meta.url).href;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function timeToHours(time) {
  if (!time || typeof time !== 'object') return null;
  return wuxiaCalendarTimeToTotalHours(time);
}

function normalizeBaseUrl(baseUrl) {
  const value = String(baseUrl || DEFAULT_EVENT_DATA_BASE_URL);
  return value.endsWith('/') ? value : `${value}/`;
}

function resolveBaseUrl(baseUrl) {
  return new URL(normalizeBaseUrl(baseUrl), MODULE_BASE_URL).href;
}

function resolveAssetUrl(baseUrl, file) {
  return new URL(file, baseUrl).href;
}

export class GeneratedEventDataProvider {
  constructor({ baseUrl, fetcher } = {}) {
    this.baseUrl = resolveBaseUrl(baseUrl || globalThis.ERA_EVENT_DATA_BASE_URL || DEFAULT_EVENT_DATA_BASE_URL);
    this.fetcher = fetcher || globalThis.fetch?.bind(globalThis);
    this.manifestCache = new Map();
    this.shardPromises = new Map();
    this.checkpointPromises = new Map();
    this.retryAfter = new Map();
  }

  // 成功和在途请求共享。旧请求晚到的失败不能移除后续请求。
  cached(cache, key, load) {
    if (!cache.has(key)) {
      const pending = load().catch(error => {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      });
      cache.set(key, pending);
    }
    return cache.get(key);
  }

  async fetchJson(file) {
    if (typeof this.fetcher !== 'function') {
      throw new Error('事件运行时资产需要 fetch；请检查浏览器环境或显式注入 fetcher');
    }
    const url = resolveAssetUrl(this.baseUrl, file);
    const waitMs = (this.retryAfter.get(url) || 0) - Date.now();
    if (waitMs > 0) throw new Error(`事件资源限流，请在 ${Math.ceil(waitMs / 1000)} 秒后重试: ${file}`);
    this.retryAfter.delete(url);
    const deadline = Date.now() + 10000;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`加载事件运行时资产超时: ${file}`);
      const controller = new AbortController();
      let timer;
      let delay = 200 * 2 ** attempt;
      let retryable = true;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`加载事件运行时资产超时: ${file}`));
            controller.abort();
          }, Math.min(4000, remaining));
        });
        const response = await Promise.race([this.fetcher(url, { signal: controller.signal, cache: 'no-cache' }), timeout]);
        if (!response?.ok) {
          const status = response?.status;
          retryable = [408, 429, 500, 502, 503, 504].includes(status);
          const header = response?.headers?.get?.('Retry-After')?.trim();
          if (header) {
            const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
            if (Number.isFinite(ms) && ms > 0) {
              delay = Math.max(delay, ms);
              if (status === 429 && (attempt >= 2 || Date.now() + delay >= deadline)) {
                this.retryAfter.set(url, Date.now() + ms);
              }
            }
          }
          throw new Error(`加载事件运行时资产失败 (${status || 'unknown'}): ${file}`);
        }
        return await Promise.race([response.json(), timeout]);
      } catch (error) {
        if (!retryable || error?.name === 'SyntaxError' || error?.name === 'AbortError' ||
          attempt >= 2 || Date.now() + delay >= deadline) {
          throw error;
        }
      } finally {
        clearTimeout(timer);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  async loadManifest() {
    return this.cached(this.manifestCache, 'manifest', () =>
      this.fetchJson('manifest.json').then(manifest => {
        if (!isPlainObject(manifest) || manifest.schemaVersion !== 1) {
          throw new Error('事件运行时 manifest schemaVersion 不受支持');
        }
        if (manifest.eventRuntimeKeyVersion !== EVENT_RUNTIME_KEY_VERSION) {
          throw new Error(
            `事件运行时 manifest 键版本不受支持: ${manifest.eventRuntimeKeyVersion}，需要 ${EVENT_RUNTIME_KEY_VERSION}`,
          );
        }
        if (!Array.isArray(manifest.events) || !Array.isArray(manifest.shards)) {
          throw new Error('事件运行时 manifest 缺少 events/shards');
        }
        return manifest;
      }),
    );
  }

  async loadShard(shard) {
    const shardId = typeof shard === 'string' ? shard : shard?.id;
    const shardInfo = typeof shard === 'string' ? null : shard;
    if (!shardId) throw new Error('loadShard 需要 shard id');
    return this.cached(this.shardPromises, shardId, () =>
      this.fetchJson(shardInfo?.file || `shards/${shardId}.json`).then(payload => {
        if (!isPlainObject(payload?.definitions)) throw new Error(`事件分片 ${shardId} 缺少 definitions`);
        return payload.definitions;
      }),
    );
  }

  async loadDefinitions(runtimeKeys = []) {
    const manifest = await this.loadManifest();
    const { entryByKey: eventMap } = getManifestIndex(manifest);
    const requested = runtimeKeys == null ? eventMap.keys() : runtimeKeys;
    const byShard = new Map();
    for (const runtimeKey of requested) {
      const metadata = eventMap.get(runtimeKey);
      if (!metadata) throw new Error(`manifest 中不存在事件 runtimeKey: ${runtimeKey}`);
      if (!byShard.has(metadata.shardId)) byShard.set(metadata.shardId, []);
      byShard.get(metadata.shardId).push(runtimeKey);
    }
    const definitions = {};
    await Promise.all(
      [...byShard.entries()].map(async ([shardId, keys]) => {
        const request = this.loadShard(shardId);
        const pending = this.shardPromises.get(shardId);
        const shard = await request;
        for (const key of keys) {
          if (!Object.prototype.hasOwnProperty.call(shard, key) || !isPlainObject(shard[key])) {
            if (this.shardPromises.get(shardId) === pending) this.shardPromises.delete(shardId);
            throw new Error(`事件分片 ${shardId} 缺少 ${key}`);
          }
          definitions[key] = shard[key];
        }
      }),
    );
    return definitions;
  }

  async loadCheckpointAtOrBefore(time) {
    const manifest = await this.loadManifest();
    const targetHour = typeof time === 'number' ? time : timeToHours(time);
    if (targetHour === null || !Array.isArray(manifest.checkpoints) || manifest.checkpoints.length === 0) return null;
    let candidate = null;
    for (const checkpoint of manifest.checkpoints) {
      if (Number(checkpoint.throughHour) > targetHour) break;
      candidate = checkpoint;
    }
    if (!candidate) return null;
    return this.cached(this.checkpointPromises, candidate.id, () =>
      this.fetchJson(candidate.file).then(checkpoint => {
        if (checkpoint?.manifestRuntimeKeyVersion !== EVENT_RUNTIME_KEY_VERSION) {
          throw new Error(
            `事件检查点键版本不受支持: ${checkpoint?.manifestRuntimeKeyVersion}，需要 ${EVENT_RUNTIME_KEY_VERSION}`,
          );
        }
        return checkpoint;
      }),
    );
  }
}

let defaultProvider;
export function getGeneratedEventDataProvider(options = {}) {
  if (Object.keys(options).length > 0) return new GeneratedEventDataProvider(options);
  if (!defaultProvider) defaultProvider = new GeneratedEventDataProvider();
  return defaultProvider;
}

export function resetGeneratedEventDataProvider() {
  defaultProvider = null;
}
