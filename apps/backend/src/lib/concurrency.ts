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
