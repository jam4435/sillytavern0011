import { getLocationScopePath } from '../shared/locationPath.js';

// Catalogs are replaced on reload. Keep each index alive only as long as its manifest.
const cache = new WeakMap();

export function getManifestIndex(manifest) {
  const previous = cache.get(manifest);
  const events = manifest.events;
  const indexes = manifest.indexes;
  if (
    previous &&
    previous.events === events &&
    previous.size === events?.length &&
    previous.indexes === indexes &&
    previous.hash === manifest.contentHash &&
    previous.version === manifest.eventRuntimeKeyVersion &&
    previous.schema === manifest.schemaVersion
  ) return previous;

  const entries = Array.isArray(events) ? events : [];
  const scopeByKey = new Map();
  for (const [scope, names] of Object.entries(indexes?.byLocation ?? {})) {
    if (Array.isArray(names)) for (const name of names) scopeByKey.set(name, scope);
  }
  for (const entry of entries) {
    if (scopeByKey.get(entry.runtimeKey) !== getLocationScopePath(entry.location)) scopeByKey.delete(entry.runtimeKey);
  }
  const conditionalKeys = Array.isArray(indexes?.conditional)
    ? indexes.conditional.map(item => (typeof item === 'string' ? item : item?.runtimeKey))
    : entries.filter(entry => entry.conditional).map(entry => entry.runtimeKey);
  const result = {
    events,
    size: events?.length,
    indexes,
    hash: manifest.contentHash,
    version: manifest.eventRuntimeKeyVersion,
    schema: manifest.schemaVersion,
    entryByKey: new Map(entries.map(entry => [entry.runtimeKey, entry])),
    conditionalKeys,
    byLocation: indexes?.byLocation || {},
    scopeByKey,
  };
  cache.set(manifest, result);
  return result;
}

export function locationMatcher(manifest, playerLocation, definitions) {
  const scope = getLocationScopePath(playerLocation);
  const index = manifest && getManifestIndex(manifest);
  return key => {
    if (!scope) return false;
    const location = definitions[key]?.事件地点;
    const indexed = index?.entryByKey.get(key)?.location === location && index?.scopeByKey.get(key);
    return scope === (indexed || getLocationScopePath(location));
  };
}
