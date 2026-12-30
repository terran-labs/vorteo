import AsyncStorage, { readItemSync } from "@/storage/app-storage";
import type { DaemonServerInfo } from "@/stores/session-store";

export const HOST_FEATURE_CACHE_STORAGE_KEY = "@vorteo:host-features:v1";

type HostFeatures = NonNullable<DaemonServerInfo["features"]>;
type HostFeatureMap = Record<string, HostFeatures>;

let memoryCache: HostFeatureMap | null = null;
let hydrationPromise: Promise<HostFeatureMap> | null = null;

function sanitizeFeatures(value: unknown): HostFeatures | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cleaned: Record<string, boolean> = {};
  let hasAny = false;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "boolean") {
      cleaned[key] = entry;
      hasAny = true;
    }
  }
  return hasAny ? (cleaned as HostFeatures) : null;
}

function parseStoredFeatureMap(raw: string | null): HostFeatureMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: HostFeatureMap = {};
    for (const [serverId, features] of Object.entries(parsed)) {
      if (typeof serverId !== "string" || serverId.length === 0) continue;
      const cleaned = sanitizeFeatures(features);
      if (cleaned) result[serverId] = cleaned;
    }
    return result;
  } catch {
    return {};
  }
}

function shallowFeaturesEqual(
  left: HostFeatures | null | undefined,
  right: HostFeatures | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Reflect.get(left, key) === Reflect.get(right, key));
}

function ensureSyncMemoryCache(): HostFeatureMap {
  if (memoryCache !== null) return memoryCache;
  memoryCache = parseStoredFeatureMap(readItemSync(HOST_FEATURE_CACHE_STORAGE_KEY));
  return memoryCache;
}

/**
 * Synchronously reads a host's last known feature flags on web (via `readItemSync`),
 * or from the in-memory cache once hydrated. Returns null when absent.
 */
export function readCachedHostFeaturesSync(serverId: string): HostFeatures | null {
  if (!serverId) return null;
  return ensureSyncMemoryCache()[serverId] ?? null;
}

/**
 * Loads persisted host feature flags asynchronously (needed on native where `readItemSync`
 * returns null) and invokes `onHydrated` with any cached entries discovered.
 */
export function hydrateCachedHostFeatures(
  onHydrated?: (entries: ReadonlyMap<string, HostFeatures>) => void,
): Promise<HostFeatureMap> {
  hydrationPromise ??= (async () => {
    try {
      const raw = await AsyncStorage.getItem(HOST_FEATURE_CACHE_STORAGE_KEY);
      const stored = parseStoredFeatureMap(raw);
      const current = ensureSyncMemoryCache();
      // Live features written during startup take precedence over older persisted entries.
      const merged: HostFeatureMap = { ...stored, ...current };
      memoryCache = merged;
      if (onHydrated && Object.keys(merged).length > 0) {
        onHydrated(new Map(Object.entries(merged)));
      }
      return merged;
    } catch {
      return ensureSyncMemoryCache();
    }
  })();
  return hydrationPromise;
}

/** Persists a host's advertised `serverInfo.features` so warm caches render before WS hello. */
export function persistHostFeatures(
  serverId: string,
  features: DaemonServerInfo["features"] | null | undefined,
): void {
  if (!serverId) return;
  const cleaned = sanitizeFeatures(features);
  if (!cleaned) return;
  const current = ensureSyncMemoryCache();
  if (shallowFeaturesEqual(current[serverId], cleaned)) return;
  const next: HostFeatureMap = { ...current, [serverId]: cleaned };
  memoryCache = next;
  void AsyncStorage.setItem(HOST_FEATURE_CACHE_STORAGE_KEY, JSON.stringify(next)).catch(() => {
    // Non-fatal: next live WS hello will repopulate in-memory features.
  });
}

/** Removes persisted feature flags when a host is removed from the registry. */
export function removeCachedHostFeatures(serverId: string): void {
  if (!serverId) return;
  const current = ensureSyncMemoryCache();
  if (!Object.hasOwn(current, serverId)) return;
  const next: HostFeatureMap = { ...current };
  delete next[serverId];
  memoryCache = next;
  void AsyncStorage.setItem(HOST_FEATURE_CACHE_STORAGE_KEY, JSON.stringify(next)).catch(() => {
    // Non-fatal cleanup failure.
  });
}

/** Test-only reset to isolate in-memory state between unit tests. */
export function resetCachedHostFeaturesForTest(): void {
  memoryCache = null;
  hydrationPromise = null;
}
