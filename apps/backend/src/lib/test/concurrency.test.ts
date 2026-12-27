import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  limitConcurrency,
  mapWithConcurrency,
  shareBatchSlots,
} from "../concurrency";

describe("limitConcurrency", () => {
  it("hands slots to the next caller in order, even after a failure", async () => {
    const run = limitConcurrency(2);
    const started: number[] = [];
    const finish = [0, 1, 2, 3].map(() => Promise.withResolvers<number>());
    const tasks = finish.map(({ promise }, i) =>
      run(() => {
        started.push(i);
        return promise;
      }),
    );
    expect(started).toEqual([0, 1]);
    finish[1].reject(new Error("offline"));
    await expect(tasks[1]).rejects.toThrow("offline");
    expect(started).toEqual([0, 1, 2]);
    finish[2].resolve(2);
    await expect(tasks[2]).resolves.toBe(2);
    expect(started).toEqual([0, 1, 2, 3]);
    finish[0].resolve(0);
    finish[3].resolve(3);
    await expect(Promise.all([tasks[0], tasks[3]])).resolves.toEqual([0, 3]);
  });

  it("wakes lower priority values first and keeps ties FIFO", async () => {
    const run = limitConcurrency(1);
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];

    const first = run(async () => {
      order.push("first");
      await gate.promise;
    }, 100);
    const large = run(async () => {
      order.push("large");
    }, 40);
    const tieA = run(async () => {
      order.push("tieA");
    }, 10);
    const tieB = run(async () => {
      order.push("tieB");
    }, 10);

    gate.resolve();
    await Promise.all([first, large, tieA, tieB]);
    expect(order).toEqual(["first", "tieA", "tieB", "large"]);
  });
});

describe("mapWithConcurrency", () => {
  it("keeps the input order and never runs more than the limit", async () => {
    const items = ["a", "b", "c", "d", "e"];
    const started = items.map(() => Promise.withResolvers<void>());
    const finish = items.map(() => Promise.withResolvers<void>());
    const startOrder: number[] = [];
    let running = 0;
    let peak = 0;
    const results = mapWithConcurrency(items, 2, async (item, index) => {
      running += 1;
      peak = Math.max(peak, running);
      startOrder.push(index);
      started[index].resolve();
      await finish[index].promise;
      running -= 1;
      return `${index}:${item}`;
    });

    await Promise.all([started[0].promise, started[1].promise]);
    expect(startOrder).toEqual([0, 1]);
    finish[1].resolve();
    await started[2].promise;
    expect(startOrder).toEqual([0, 1, 2]);
    finish[0].resolve();
    await started[3].promise;
    finish[3].resolve();
    await started[4].promise;
    expect(startOrder).toEqual([0, 1, 2, 3, 4]);
    finish[4].resolve();
    finish[2].resolve();

    await expect(results).resolves.toEqual(["0:a", "1:b", "2:c", "3:d", "4:e"]);
    expect(peak).toBe(2);
  });

  it("returns an empty array for no items", async () => {
    await expect(
      mapWithConcurrency([], 3, () => Promise.resolve(1)),
    ).resolves.toEqual([]);
  });
});

describe("shareBatchSlots", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function heldBatches() {
    const started: string[] = [];
    const batches = new Map<
      string,
      { begun: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> }
    >();
    const batch = (name: string) => {
      const known = batches.get(name) ?? {
        begun: Promise.withResolvers<void>(),
        held: Promise.withResolvers<void>(),
      };
      batches.set(name, known);
      return known;
    };
    return {
      started,
      begun: (name: string) => batch(name).begun.promise,
      run: ([name]: string[]) => {
        started.push(name);
        batch(name).begun.resolve();
        return batch(name).held.promise;
      },
      finish: (...names: string[]) => {
        for (const name of names) batch(name).held.resolve();
      },
      fail: (name: string) => {
        batch(name).held.reject(new Error("offline"));
      },
    };
  }

  it("limits one read and hands a free slot to its next batch", async () => {
    const { run: runBatches } = shareBatchSlots({ perRead: 3, extraSlots: 10 });
    const batches = heldBatches();
    const read = runBatches(["a", "b", "c", "d", "e"], batches.run);
    expect(batches.started).toEqual(["a", "b", "c"]);
    batches.finish("b");
    await batches.begun("d");
    expect(batches.started).toEqual(["a", "b", "c", "d"]);
    batches.finish("a");
    await batches.begun("e");
    batches.finish("c", "d", "e");
    await read;
  });

  it("starts a small read at once while stuck reads hold every shared slot", async () => {
    const { run: runBatches } = shareBatchSlots({ perRead: 3, extraSlots: 3 });
    const batches = heldBatches();
    const large = ["a", "b"].map((read) =>
      runBatches(
        [1, 2, 3].map((n) => read + n),
        batches.run,
      ),
    );
    expect(batches.started).toEqual(["a1", "a2", "a3", "b1", "b2"]);

    const small = runBatches(["small"], batches.run);
    expect(batches.started).toContain("small");
    batches.finish("small");
    await small;

    batches.finish("a1", "a2", "a3", "b1", "b2");
    await batches.begun("b3");
    batches.finish("b3");
    await Promise.all(large);
  });

  it("keeps half of the shared slots away from background reads", async () => {
    const { run: runBatches } = shareBatchSlots({ perRead: 4, extraSlots: 2 });
    const batches = heldBatches();
    const background = runBatches(["b1", "b2"], batches.run, {
      priority: "background",
    });
    const second = runBatches(["c1", "c2"], batches.run, {
      priority: "background",
    });
    const interactive = runBatches(["i1", "i2"], batches.run);
    expect(batches.started).toEqual(["b1", "b2", "c1", "i1", "i2"]);
    batches.finish("b1", "b2", "c1", "i1", "i2");
    await batches.begun("c2");
    batches.finish("c2");
    await Promise.all([background, second, interactive]);
  });

  it("splits a short read over the slots that are free when it starts", async () => {
    const { run } = shareBatchSlots({
      perRead: 4,
      extraSlots: 4,
      batchSize: 100,
      minBatchSize: 10,
    });
    const items = Array.from({ length: 100 }, (_, index) => index);
    const sizesOf = (priority: "interactive" | "background") => {
      const sizes: number[] = [];
      const held = Promise.withResolvers<void>();
      const read = run(
        items,
        (batch) => {
          sizes.push(batch.length);
          return held.promise;
        },
        { priority },
      );
      return { sizes, end: () => (held.resolve(), read) };
    };

    const reads = [
      sizesOf("background"),
      sizesOf("interactive"),
      sizesOf("interactive"),
      sizesOf("interactive"),
    ];

    expect(reads.map(({ sizes }) => sizes)).toEqual([
      [100],
      [25, 25, 25, 25],
      [50, 50],
      [100],
    ]);
    await Promise.all(reads.map(({ end }) => end()));
  });

  it("closes the extra slots after a refusal and reads everything one batch at a time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const closings: unknown[] = [];
    const { run } = shareBatchSlots({
      perRead: 4,
      extraSlots: 9,
      batchSize: 4,
      minBatchSize: 1,
      closedMs: 60_000,
      onClose: (error) => closings.push(error),
    });
    const refusal = new Error("HTTP 429");
    let inFlight = 0;
    const upstream = (limit: number) => {
      const sizes: number[] = [];
      const read: number[] = [];
      return {
        sizes,
        read,
        task: async (batch: number[]) => {
          sizes.push(batch.length);
          inFlight += 1;
          const refused = inFlight > limit;
          await Promise.resolve();
          await Promise.resolve();
          inFlight -= 1;
          if (refused) throw refusal;
          read.push(...batch);
        },
      };
    };

    const first = upstream(1);
    await run([1, 2, 3, 4], first.task);
    expect(first.sizes).toEqual([1, 1, 1, 1, 3]);
    expect(first.read.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(closings).toEqual([refusal]);

    const closed = upstream(1);
    await run([1, 2, 3, 4, 5], closed.task);
    expect(closed.sizes).toEqual([4, 1]);

    vi.advanceTimersByTime(60_000);
    const open = upstream(4);
    await run([1, 2, 3, 4], open.task);
    expect(open.sizes).toEqual([1, 1, 1, 1]);
  });

  it("tries its own batch again when it failed next to other batches", async () => {
    const { run } = shareBatchSlots({ perRead: 2, extraSlots: 1 });
    const tried: string[] = [];
    await run(["own", "extra"], async ([name]) => {
      tried.push(name);
      if (tried.length === 1) throw new Error("HTTP 429");
    });
    expect(tried).toEqual(["own", "extra", "own"]);
  });

  it("rejects at once when a batch fails alone, and at the second try otherwise", async () => {
    const tries = async (items: string[]) => {
      const { run } = shareBatchSlots({ perRead: 3, extraSlots: 3 });
      let count = 0;
      const read = run(items, async () => {
        count += 1;
        throw new Error("offline");
      });
      await expect(read).rejects.toThrow("offline");
      return count;
    };
    expect(await tries(["a"])).toBe(1);
    expect(await tries(["a", "b", "c", "d", "e"])).toBe(4);
  });

  it("drops a stuck extra batch and reads it again without a time limit", async () => {
    const { run } = shareBatchSlots({
      perRead: 2,
      extraSlots: 1,
      extraTimeoutMs: 20,
    });
    const limited: [string, boolean][] = [];
    await run(["own", "stuck"], async ([name], signal) => {
      limited.push([name, signal !== undefined]);
      if (!signal) return;
      await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("timeout")));
      });
    });
    expect(limited).toEqual([
      ["own", false],
      ["stuck", true],
      ["stuck", false],
    ]);
  });

  it("keeps the extra slots open when the caller cancels its read", async () => {
    const { run } = shareBatchSlots({ perRead: 2, extraSlots: 1 });
    const cancel = new AbortController();
    const cancelled = run(
      ["a", "b", "c"],
      async (_batch, signal) => {
        cancel.abort();
        await Promise.resolve();
        signal?.throwIfAborted();
      },
      { signal: cancel.signal },
    );
    await expect(cancelled).rejects.toThrow("aborted");

    const batches = heldBatches();
    const next = run(["d", "e"], batches.run);
    expect(batches.started).toEqual(["d", "e"]);
    batches.finish("d", "e");
    await next;
  });
});
