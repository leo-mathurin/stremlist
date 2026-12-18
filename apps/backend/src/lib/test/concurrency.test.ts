import { describe, expect, it } from "vite-plus/test";
import { limitConcurrency, mapWithConcurrency } from "../concurrency";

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

  it("wakes lower priority values first, keeps ties FIFO, and evaluates dynamic priority", async () => {
    const run = limitConcurrency(1);
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    let dynamic = 50;

    const first = run(async () => {
      order.push("first");
      await gate.promise;
    }, 100);
    const large = run(async () => {
      order.push("large");
    }, 40);
    const dynamicTask = run(
      async () => {
        order.push("dynamic");
      },
      () => dynamic,
    );
    const tieA = run(async () => {
      order.push("tieA");
    }, 10);
    const tieB = run(async () => {
      order.push("tieB");
    }, 10);

    expect(run.hasHigherPriority(40)).toBe(true);
    expect(run.hasHigherPriority(10)).toBe(false);
    dynamic = 5;
    expect(run.hasHigherPriority(10)).toBe(true);

    gate.resolve();
    await Promise.all([first, large, dynamicTask, tieA, tieB]);
    expect(order).toEqual(["first", "dynamic", "tieA", "tieB", "large"]);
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
