import { getCache } from "@vercel/functions";
import { createHash } from "node:crypto";
import { timeCatalogCall } from "./catalog-timing";

const REQUEST_CONTEXT: unique symbol = Symbol.for("@vercel/request-context");
const NAMESPACE = "stremlist-v1";
const READ_TIMEOUT_MS = 50;
const WRITE_TIMEOUT_MS = 250;
const MAX_VALUE_LENGTH = 1_900_000;
const MAX_SLOW_READS = 3;
const PAUSE_MS = 30_000;
const TIMED_OUT = Symbol("timed out");

interface RequestContextHolder {
  [REQUEST_CONTEXT]?: { get?: () => { cache?: unknown } | undefined };
}

let slowReads = 0;
let pausedUntil = 0;

function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function runtimeCache() {
  const holder: typeof globalThis & RequestContextHolder = globalThis;
  if (!holder[REQUEST_CONTEXT]?.get?.()?.cache) return null;
  return getCache({ namespace: NAMESPACE, keyHashFunction: hashKey });
}

async function within<T>(promise: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => {
          resolve(TIMED_OUT);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A value that any instance of the region stored with `writeShared`, or null.
 * Never throws and never waits more than 50 ms, so the caller can always go
 * to the durable store. After three slow or failed reads in a row, the
 * instance stops asking for 30 seconds.
 *
 * Always null outside of Vercel, where `getCache` would fall back to a map in
 * memory that never evicts. Keys are hashed with SHA-256, because the default
 * hash of `getCache` has only 32 bits and two Lists could share an entry.
 */
export async function readShared(key: string) {
  if (Date.now() < pausedUntil) return null;
  const cache = runtimeCache();
  if (!cache) return null;
  try {
    const value = await timeCatalogCall("runtimeCache", () =>
      within(cache.get(key), READ_TIMEOUT_MS),
    );
    if (value !== TIMED_OUT) {
      slowReads = 0;
      return value ?? null;
    }
  } catch (error) {
    console.error("Runtime Cache read failed:", error);
  }
  if (++slowReads >= MAX_SLOW_READS) {
    slowReads = 0;
    pausedUntil = Date.now() + PAUSE_MS;
  }
  return null;
}

/**
 * Store a JSON value for the other instances of the region. A failure is only
 * logged. `length` is the approximate JSON length: a value near the 2 MB
 * limit of the Runtime Cache is not stored.
 */
export async function writeShared(
  key: string,
  value: unknown,
  { ttlMs, length }: { ttlMs: number; length: number },
) {
  if (length > MAX_VALUE_LENGTH) return;
  const cache = runtimeCache();
  if (!cache) return;
  try {
    await within(
      cache.set(key, value, { ttl: Math.ceil(ttlMs / 1000), name: "" }),
      WRITE_TIMEOUT_MS,
    );
  } catch (error) {
    console.error("Runtime Cache write failed:", error);
  }
}

/** Remove a value for every instance of the region. A failure is only logged. */
export async function deleteShared(key: string) {
  const cache = runtimeCache();
  if (!cache) return;
  try {
    await within(cache.delete(key), WRITE_TIMEOUT_MS);
  } catch (error) {
    console.error("Runtime Cache delete failed:", error);
  }
}

/** Read the Runtime Cache again after a pause, like a new instance. */
export function resumeSharedReads() {
  slowReads = 0;
  pausedUntil = 0;
}
