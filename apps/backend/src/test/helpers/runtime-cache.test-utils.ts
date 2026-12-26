import { afterEach, beforeEach } from "vite-plus/test";
import { resumeSharedReads } from "../../lib/shared-cache";

const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

interface Entry {
  value: string;
  expiresAt: number;
}

/**
 * Gives the calling test file the Vercel Runtime Cache that a deployed
 * function finds in its request context. Values go through JSON, and entries
 * end after their `ttl`, like in the real store. `state.mode` plays a store
 * that fails or never answers.
 */
export function useRuntimeCache() {
  const entries = new Map<string, Entry>();
  const state = {
    mode: "ok" as "ok" | "fails" | "hangs",
    reads: 0,
    names: new Set<string | undefined>(),
  };
  const pending: Promise<unknown>[] = [];
  let previous: PropertyDescriptor | undefined;

  async function answer<T>(run: () => T) {
    if (state.mode === "hangs") return new Promise<T>(() => {});
    await Promise.resolve();
    if (state.mode === "fails") throw new Error("Runtime Cache is down");
    return run();
  }

  const cache = {
    get: (key: string) => {
      state.reads += 1;
      return answer(() => {
        const entry = entries.get(key);
        if (!entry || entry.expiresAt <= Date.now()) return null;
        return JSON.parse(entry.value) as unknown;
      });
    },
    set: (
      key: string,
      value: unknown,
      options: { ttl: number; name?: string },
    ) =>
      answer(() => {
        state.names.add(options.name);
        entries.set(key, {
          value: JSON.stringify(value),
          expiresAt: Date.now() + options.ttl * 1000,
        });
      }),
    delete: (key: string) =>
      answer(() => {
        entries.delete(key);
      }),
  };

  beforeEach(() => {
    entries.clear();
    pending.length = 0;
    state.mode = "ok";
    state.reads = 0;
    state.names.clear();
    resumeSharedReads();
    previous = Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT);
    Reflect.set(globalThis, REQUEST_CONTEXT, {
      get: () => ({
        cache,
        waitUntil: (task: Promise<unknown>) => pending.push(task),
      }),
    });
    process.env.VERCEL = "1";
  });

  afterEach(async () => {
    await Promise.all(pending);
    delete process.env.VERCEL;
    if (previous) Object.defineProperty(globalThis, REQUEST_CONTEXT, previous);
    else Reflect.deleteProperty(globalThis, REQUEST_CONTEXT);
  });

  return {
    entries,
    state,
    settle: async () => {
      await Promise.all(pending.splice(0));
    },
  };
}
