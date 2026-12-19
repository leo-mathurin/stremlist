import { LRUCache } from "lru-cache";

/**
 * Limits of an LruCache. An instance lives for hours on Vercel Fluid, so every
 * in-memory cache needs a cap on its entries and, for large values, on their
 * total weight.
 */
export interface LruOptions {
  maxEntries: number;
  /**
   * Most total weight (about the JSON length of the values, in bytes). An
   * entry heavier than this alone is not kept.
   */
  maxWeight?: number;
  /**
   * Default time to live of an entry; none when absent. Pass `Infinity` to
   * enable per-entry TTLs without expiring entries that omit `ttlMs`.
   */
  ttlMs?: number;
}

export interface LruSetOptions {
  weight?: number;
  /** Replaces the cache's default time to live for this entry. */
  ttlMs?: number;
}

const SWEEP_INTERVAL_MS = 1000;
const NO_TTL_MS = 100 * 365 * 24 * 60 * 60_000;

function toPositiveTtl(ttlMs: number) {
  return Number.isFinite(ttlMs) ? Math.max(1, Math.ceil(ttlMs) - 1) : NO_TTL_MS;
}

/**
 * Thin wrapper around `lru-cache` supporting nullable values, entry/weight
 * caps, per-entry TTLs, and periodic stale purging on writes.
 */
export class LruCache<K extends {}, V> {
  private readonly cache: LRUCache<K, { value: V }>;
  private readonly hasWeightLimit: boolean;
  private readonly hasTtl: boolean;
  private readonly defaultTtlMs?: number;
  private nextSweepAt = 0;
  private sweepNow: number | null = null;

  constructor(options: LruOptions) {
    this.hasWeightLimit = options.maxWeight !== undefined;
    this.hasTtl = options.ttlMs !== undefined;
    this.defaultTtlMs = options.ttlMs;
    this.cache = new LRUCache<K, { value: V }>({
      max: options.maxEntries,
      ...(options.maxWeight !== undefined
        ? { maxSize: Math.ceil(options.maxWeight), sizeCalculation: () => 1 }
        : {}),
      ...(options.ttlMs !== undefined
        ? {
            ttl: toPositiveTtl(options.ttlMs),
            ttlResolution: 0,
            perf: { now: () => this.sweepNow ?? Date.now() },
          }
        : {}),
    });
  }

  get size() {
    return this.cache.size;
  }

  /** The total weight of the entries kept now. */
  get weight() {
    return this.cache.calculatedSize;
  }

  /** The value, or undefined when it is missing or expired. */
  get(key: K) {
    return this.cache.get(key)?.value;
  }

  /** Whether a live entry exists. Does not count as a use. */
  has(key: K) {
    if (this.cache.has(key)) return true;
    if (this.hasTtl) this.cache.delete(key);
    return false;
  }

  set(key: K, value: V, options: LruSetOptions = {}) {
    if (this.hasTtl) {
      const now = Date.now();
      if (now >= this.nextSweepAt) {
        this.nextSweepAt = now + SWEEP_INTERVAL_MS;
        this.sweepNow = now;
        try {
          this.cache.purgeStale();
        } finally {
          this.sweepNow = null;
        }
      }
    }
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    if (ttlMs !== undefined && ttlMs <= 0) {
      this.cache.delete(key);
      return;
    }
    const setOptions: LRUCache.SetOptions<K, { value: V }, unknown> = {};
    if (this.hasTtl && ttlMs !== undefined) {
      setOptions.ttl = toPositiveTtl(ttlMs);
    }
    if (this.hasWeightLimit) {
      setOptions.size = Math.max(1, Math.ceil(options.weight ?? 1));
    }
    this.cache.set(key, { value }, setOptions);
  }

  delete(key: K) {
    return this.cache.delete(key);
  }

  clear() {
    this.cache.clear();
  }

  /** The keys of live entries, least recently used first. */
  keys() {
    return [...this.cache.rkeys()];
  }
}
