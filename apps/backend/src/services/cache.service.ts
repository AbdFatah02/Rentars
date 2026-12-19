import { connectRedis, redisClient } from '@/config/redis.js';
import {
  REDIS_KEY_PREFIX,
  boundedTtl,
  assertValueSize,
} from '@/config/redisKeys.js';
import { incCounter, cacheOperationsTotal } from '@/middleware/metrics.middleware.js';

/**
 * All cache keys are namespaced under `<env>:<service>:cache:` so keys cannot
 * collide across environments/services sharing a Redis instance.
 */
function namespaced(key: string): string {
  return `${REDIS_KEY_PREFIX}:cache:${key}`;
}

async function ensureConnected(): Promise<void> {
  try {
    await connectRedis();
  } catch {
    // Redis unavailable — cache operations will be no-ops
  }
}

/**
 * Retrieve a cached value by key.
 *
 * @template T - Expected type of the cached value
 * @param key - Cache key
 * @returns The cached value, or null if not found or Redis is unavailable
 * @example
 * const properties = await cache.get<Property[]>('properties:all');
 */
export async function get<T>(key: string): Promise<T | null> {
  try {
    await ensureConnected();
    const value = await redisClient.get(namespaced(key));
    // Use strict null check: Redis returns null for missing keys.
    // A stored value of 0, false, or "" serialises to a non-null string and must
    // not be discarded by JavaScript's falsy coercion.
    if (value === null || value === undefined) {
      incCounter(cacheOperationsTotal, { result: 'miss', domain: 'cache' });
      return null;
    }
    incCounter(cacheOperationsTotal, { result: 'hit', domain: 'cache' });
    return JSON.parse(value) as T;
  } catch {
    incCounter(cacheOperationsTotal, { result: 'error', domain: 'cache' });
    return null;
  }
}

/**
 * Store a value in the cache with a TTL.
 *
 * @param key - Cache key
 * @param value - Value to cache (must be JSON-serialisable)
 * @param ttlSeconds - Seconds until the key expires
 * @example
 * await cache.set('properties:all', properties, 60);
 */
export async function set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  // Guard: Redis EX requires a finite positive integer. Zero, negative, fractional,
  // and infinite values would either be rejected by Redis or silently discard data.
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || !Number.isInteger(ttlSeconds)) {
    throw new Error(
      `cache.set: ttlSeconds must be a finite positive integer, got ${ttlSeconds}`,
    );
  }
  try {
    await ensureConnected();
    const payload = JSON.stringify(value);
    assertValueSize(payload);
    await redisClient.set(namespaced(key), payload, { EX: boundedTtl(ttlSeconds) });
  } catch {
    // Cache miss is non-fatal
  }
}

/**
 * Freshness metadata for a cached entry.
 */
export interface CacheEntryMetadata<T> {
  value: T;
  /** Milliseconds since the entry was written, or null if unknown. */
  ageMs: number | null;
  /** True when the entry is within the caller-supplied freshness threshold. */
  fresh: boolean;
  /** True when the entry exists but is older than the freshness threshold. */
  stale: boolean;
}

/**
 * Retrieve a cached value together with its age and freshness status.
 *
 * Unlike {@link get}, this never hides the distinction between a missing entry
 * and an entry that is present but too old to be trusted. Callers that make
 * payment-critical decisions can therefore refuse stale data explicitly instead
 * of silently falling back to a default.
 *
 * @param key - Cache key
 * @param maxAgeMs - Maximum acceptable age in milliseconds for the entry to be
 *   considered fresh. Entries older than this are returned with `stale: true`.
 * @returns Metadata describing the entry, or null when the key is missing or
 *   Redis is unavailable.
 */
export async function getWithMetadata<T>(
  key: string,
  maxAgeMs: number,
): Promise<CacheEntryMetadata<T> | null> {
  try {
    await ensureConnected();
    const raw = await redisClient.get(namespaced(key));
    if (raw === null || raw === undefined) {
      incCounter(cacheOperationsTotal, { result: 'miss', domain: 'cache' });
      return null;
    }

    const parsed = JSON.parse(raw) as unknown;
    // Entries written via setWithTimestamp carry an envelope; legacy plain
    // values have no timestamp and are reported with an unknown age.
    let value: T;
    let ageMs: number | null = null;
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      '__cachedAt' in (parsed as Record<string, unknown>)
    ) {
      const envelope = parsed as { __cachedAt: unknown; value: unknown };
      value = envelope.value as T;
      if (typeof envelope.__cachedAt === 'number' && Number.isFinite(envelope.__cachedAt)) {
        ageMs = Math.max(0, Date.now() - envelope.__cachedAt);
      }
    } else {
      value = parsed as T;
    }

    const fresh = ageMs !== null && ageMs <= maxAgeMs;
    incCounter(cacheOperationsTotal, {
      result: fresh ? 'hit' : 'stale',
      domain: 'cache',
    });
    return { value, ageMs, fresh, stale: !fresh };
  } catch {
    incCounter(cacheOperationsTotal, { result: 'error', domain: 'cache' });
    return null;
  }
}

/**
 * Store a value in the cache wrapped with a write timestamp so that
 * {@link getWithMetadata} can report its age.
 *
 * @param key - Cache key
 * @param value - Value to cache (must be JSON-serialisable)
 * @param ttlSeconds - Seconds until the key expires
 */
export async function setWithTimestamp(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || !Number.isInteger(ttlSeconds)) {
    throw new Error(
      `cache.setWithTimestamp: ttlSeconds must be a finite positive integer, got ${ttlSeconds}`,
    );
  }
  try {
    await ensureConnected();
    const payload = JSON.stringify({ __cachedAt: Date.now(), value });
    assertValueSize(payload);
    await redisClient.set(namespaced(key), payload, { EX: boundedTtl(ttlSeconds) });
  } catch {
    // Cache miss is non-fatal
  }
}

/**
 * Delete a single key from the cache.
 *
 * @param key - Cache key to remove
 */
export async function del(key: string): Promise<void> {
  try {
    await ensureConnected();
    await redisClient.del(namespaced(key));
  } catch {
    // Ignore
  }
}

/**
 * Delete all keys matching a glob pattern.
 * Useful for bulk cache invalidation (e.g., `properties:*`).
 *
 * @param pattern - Redis KEYS glob pattern
 * @example
 * await cache.invalidatePattern('property:*');
 */
export async function invalidatePattern(pattern: string): Promise<void> {
  try {
    await ensureConnected();
    const rawKeys = await redisClient.keys(namespaced(pattern));
    // Normalise to an empty array in case the client returns null/undefined
    // on a temporary response anomaly, preventing a runtime exception.
    const keys: string[] = Array.isArray(rawKeys) ? rawKeys : [];
    if (keys.length > 0) {
      await redisClient.del(keys);
    }
  } catch {
    // Ignore
  }
}
