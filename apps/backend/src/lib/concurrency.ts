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
 * Run independent batches of one read side by side, with slots that every
 * read of the instance shares. A read always has one batch of its own in
 * flight, so a large or stuck read never makes another one wait. It adds up
 * to `perRead - 1` more while the instance has `extraSlots` free. Background
 * reads leave half of these slots to reads that someone waits for.
 */
export function shareBatchSlots({
  perRead,
  extraSlots,
}: {
  perRead: number;
  extraSlots: number;
}) {
  let free = extraSlots;
  return async function runBatches<T>(
    batches: readonly T[],
    task: (batch: T) => Promise<void>,
    priority: "interactive" | "background" = "interactive",
  ) {
    const reserved = priority === "background" ? Math.ceil(extraSlots / 2) : 0;
    const extras: Promise<void>[] = [];
    let next = 0;
    let running = 0;
    const addExtras = () => {
      while (
        next < batches.length &&
        running < perRead - 1 &&
        free > reserved
      ) {
        free -= 1;
        running += 1;
        const extra = task(batches[next++]).finally(() => {
          free += 1;
          running -= 1;
          addExtras();
        });
        extra.catch(() => undefined);
        extras.push(extra);
      }
    };
    while (next < batches.length) {
      const own = task(batches[next++]);
      addExtras();
      await own;
    }
    await Promise.all(extras);
  };
}
