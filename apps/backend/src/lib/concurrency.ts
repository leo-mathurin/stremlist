import PQueue from "p-queue";

/**
 * Share a fixed number of slots across independent calls. Lower priority
 * values run first; equal priorities run in arrival order.
 */
export function limitConcurrency(limit: number) {
  const queue = new PQueue({ concurrency: limit });
  return function run<T>(task: () => Promise<T>, priority = 0) {
    return queue.add(() => task(), { priority: -priority });
  };
}

/** Run `task` over `items` with at most `limit` in flight. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
) {
  if (items.length === 0) return [];
  const queue = new PQueue({ concurrency: limit });
  return queue.addAll(items.map((item, index) => () => task(item, index)));
}

/**
 * Read the items of one read in batches side by side, with extra slots that
 * every read of the instance shares. A read always has one batch of its own
 * in flight, so a large or stuck read never makes another one wait. Background
 * reads leave half of the extra slots to reads that someone waits for.
 *
 * A batch has `batchSize` items. When someone waits, a short read is split
 * down to `minBatchSize` over the slots that are free when it starts.
 *
 * When a batch fails or an extra one takes longer than `extraTimeoutMs`, the
 * extra slots close for `closedMs`: reads then send one batch at a time. The
 * failed batch is read again when nothing else is in flight, and only a batch
 * that failed alone rejects the read. `task` must stop when its signal aborts.
 * `reopen` opens the extra slots again (tests).
 */
export function shareBatchSlots({
  perRead,
  extraSlots,
  batchSize = 1,
  minBatchSize = batchSize,
  extraTimeoutMs = 10_000,
  closedMs = 5 * 60_000,
  onClose,
}: {
  perRead: number;
  extraSlots: number;
  batchSize?: number;
  minBatchSize?: number;
  extraTimeoutMs?: number;
  closedMs?: number;
  onClose?: (error: unknown) => void;
}) {
  const extras = new Set<Promise<void>>();
  let closedUntil = 0;

  async function run<T>(
    items: readonly T[],
    task: (batch: T[], signal?: AbortSignal) => Promise<void>,
    {
      priority = "interactive",
      signal,
    }: { priority?: "interactive" | "background"; signal?: AbortSignal } = {},
  ) {
    const reserved = priority === "background" ? Math.ceil(extraSlots / 2) : 0;
    const pending = [...items];
    const mine = new Set<Promise<void>>();

    const isClosed = () => Date.now() < closedUntil;
    const freeSlots = () =>
      isClosed() || signal?.aborted
        ? 0
        : Math.min(
            perRead - 1 - mine.size,
            Math.max(0, extraSlots - reserved - extras.size),
          );
    const share = Math.ceil(items.length / (1 + freeSlots()));
    const splitSize =
      priority === "background"
        ? batchSize
        : Math.min(batchSize, Math.max(minBatchSize, share));

    const take = () => pending.splice(0, isClosed() ? batchSize : splitSize);
    const giveBack = (batch: T[], error: unknown) => {
      pending.unshift(...batch);
      if (signal?.aborted) return;
      if (!isClosed()) onClose?.(error);
      closedUntil = Date.now() + closedMs;
    };
    const addExtras = () => {
      while (pending.length > 0 && freeSlots() > 0) {
        const batch = take();
        const late = new AbortController();
        const timer = setTimeout(() => {
          late.abort(new Error(`No answer in ${extraTimeoutMs} ms`));
        }, extraTimeoutMs);
        const extra = task(
          batch,
          signal ? AbortSignal.any([signal, late.signal]) : late.signal,
        )
          .catch((error: unknown) => giveBack(batch, error))
          .finally(() => {
            clearTimeout(timer);
            extras.delete(extra);
            mine.delete(extra);
            addExtras();
          });
        extras.add(extra);
        mine.add(extra);
      }
    };

    while (pending.length > 0 || mine.size > 0) {
      if (pending.length === 0) {
        await Promise.race(mine);
        continue;
      }
      const batch = take();
      const own = task(batch, signal);
      addExtras();
      const startedAlone = extras.size === 0;
      try {
        await own;
      } catch (error) {
        giveBack(batch, error);
        if (signal?.aborted || (startedAlone && extras.size === 0)) {
          throw error;
        }
        await Promise.all(extras);
        await task(take(), signal);
      }
    }
  }

  return {
    run,
    reopen: () => {
      closedUntil = 0;
    },
  };
}
