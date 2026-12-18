/**
 * Share a fixed number of slots across independent calls. Lower priority
 * values run first; equal priorities run in arrival order.
 */
export function limitConcurrency(limit: number) {
  const waiting: { ready: () => void; priority: () => number }[] = [];
  let active = 0;

  function takeNext() {
    if (waiting.length === 0) return undefined;
    let best = 0;
    let bestPriority = waiting[0].priority();
    for (let i = 1; i < waiting.length; i++) {
      const value = waiting[i].priority();
      if (value < bestPriority) {
        bestPriority = value;
        best = i;
      }
    }
    return waiting.splice(best, 1)[0];
  }

  async function run<T>(
    task: () => Promise<T>,
    priority: number | (() => number) = 0,
  ) {
    const readPriority =
      typeof priority === "function" ? priority : () => priority;
    if (active < limit) active++;
    else {
      await new Promise<void>((ready) => {
        waiting.push({ ready, priority: readPriority });
      });
    }
    try {
      return await task();
    } finally {
      const next = takeNext();
      if (next) next.ready();
      else active--;
    }
  }

  run.hasHigherPriority = (priority: number) =>
    waiting.some((entry) => entry.priority() < priority);

  return run;
}

/** Run `task` over `items` with at most `limit` in flight. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
) {
  const results: R[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return results;
}
