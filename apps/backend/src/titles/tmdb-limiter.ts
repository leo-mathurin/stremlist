import { AsyncLocalStorage } from "node:async_hooks";
import { scheduleBackgroundTask } from "../lib/background";
import { HttpError } from "../providers/http";
import { currentReadPriority } from "../providers/read-priority";

export class TmdbRateLimitedError extends Error {
  constructor(
    readonly reason: "cooldown" | "saturated" | "timeout",
    readonly retryAfterMs = 0,
  ) {
    super(`TMDB request deferred (${reason})`);
    this.name = "TmdbRateLimitedError";
  }
}

export function isTmdbThrottle(error: unknown) {
  return (
    error instanceof TmdbRateLimitedError ||
    (error instanceof HttpError && error.status === 429)
  );
}

const BACKGROUND_LIMIT = 20;
const MAX_QUEUE = 120;

interface SharedRead {
  interactiveUntil: number;
}

interface Waiter {
  read: SharedRead;
  deadline: number;
  resolve: () => void;
  reject: (error: TmdbRateLimitedError) => void;
}

/** One rolling window per instance, shared by every TMDB endpoint and retry. */
export class TmdbLimiter {
  private readonly budgets = new AsyncLocalStorage<number>();
  private readonly reads = new AsyncLocalStorage<SharedRead>();
  private readonly sent: number[] = [];
  private readonly backgroundSent: number[] = [];
  private readonly interactive: Waiter[] = [];
  private readonly background: Waiter[] = [];
  private blockedUntil = 0;
  private sleeping = false;

  constructor(
    private readonly options: {
      limit?: number;
      windowMs?: number;
      interactiveMaxWaitMs?: number;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  /** Queued lookups and retries keep priority only while a caller is waiting. */
  async withinBudget(budgetMs: number, work: () => Promise<void>) {
    if (!Number.isFinite(budgetMs)) return work();
    const completion = this.budgets.run(this.now() + budgetMs, work);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        completion,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), budgetMs);
        }),
      ]);
      if (timedOut) scheduleBackgroundTask(() => completion);
    } finally {
      clearTimeout(timer);
    }
  }

  private priorityUntil() {
    return currentReadPriority() === "background"
      ? -Infinity
      : (this.budgets.getStore() ?? Infinity);
  }

  /** A catalog that joins a prewarm can use its reserved slots for the same work. */
  share<T>(start: () => Promise<T>) {
    const read = { interactiveUntil: this.priorityUntil() };
    const result = this.reads.run(read, start);
    return () => {
      const until = this.priorityUntil();
      if (until > read.interactiveUntil && until > this.now()) {
        read.interactiveUntil = until;
        const deadline =
          this.now() + (this.options.interactiveMaxWaitMs ?? 5000);
        for (const waiter of this.background.filter(
          (item) => item.read === read,
        )) {
          if (this.interactive.length >= MAX_QUEUE) break;
          this.background.splice(this.background.indexOf(waiter), 1);
          waiter.deadline = deadline;
          this.interactive.push(waiter);
        }
        void this.drain();
      }
      return result;
    };
  }

  private releaseExpired(now: number) {
    for (let i = 0; i < this.interactive.length;) {
      const waiter = this.interactive[i];
      if (waiter.read.interactiveUntil > now) {
        i++;
        continue;
      }
      this.interactive.splice(i, 1);
      if (this.blockedUntil > now || this.background.length >= MAX_QUEUE) {
        waiter.reject(
          new TmdbRateLimitedError(
            this.blockedUntil > now ? "cooldown" : "saturated",
          ),
        );
      } else {
        waiter.deadline = now + 15_000;
        this.background.push(waiter);
      }
    }
  }

  acquire() {
    const now = this.now();
    const read = this.reads.getStore() ?? {
      interactiveUntil: this.priorityUntil(),
    };
    const background = read.interactiveUntil <= now;
    const queue = background ? this.background : this.interactive;
    if (queue.length >= MAX_QUEUE) this.releaseExpired(now);
    const deadline =
      now + (background ? 15_000 : (this.options.interactiveMaxWaitMs ?? 5000));
    if (this.blockedUntil > (background ? now : deadline)) {
      return Promise.reject(
        new TmdbRateLimitedError("cooldown", this.blockedUntil - now),
      );
    }
    if (queue.length >= MAX_QUEUE) {
      return Promise.reject(new TmdbRateLimitedError("saturated"));
    }
    return new Promise<void>((resolve, reject) => {
      queue.push({ deadline, resolve, reject, read });
      void this.drain();
    });
  }

  onRateLimited(retryAfterMs: number | null) {
    const until = this.now() + Math.max(500, retryAfterMs ?? 1000);
    this.blockedUntil = Math.max(this.blockedUntil, until);
    this.releaseExpired(this.now());
    for (const waiter of this.background.splice(0)) {
      waiter.reject(
        new TmdbRateLimitedError("cooldown", this.blockedUntil - this.now()),
      );
    }
  }

  private async drain() {
    const {
      limit = 30,
      windowMs = 1000,
      sleep = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms)),
    } = this.options;
    while (this.interactive.length || this.background.length) {
      const now = this.now();
      this.releaseExpired(now);
      for (const window of [this.sent, this.backgroundSent]) {
        while (window.length && window[0] + windowMs <= now) window.shift();
      }
      for (const queue of [this.interactive, this.background]) {
        while (
          queue.length &&
          queue[0].deadline <= Math.max(now, this.blockedUntil)
        ) {
          queue.shift()?.reject(new TmdbRateLimitedError("timeout"));
        }
      }
      const next = this.interactive[0] ?? this.background[0];
      if (!next) break;
      const background = this.interactive.length === 0;
      const ready = Math.max(
        this.blockedUntil,
        this.sent.length >= limit ? this.sent[0] + windowMs + 1 : now,
        background && this.backgroundSent.length >= BACKGROUND_LIMIT
          ? this.backgroundSent[0] + windowMs + 1
          : now,
      );
      if (ready > now) {
        if (this.sleeping) return;
        this.sleeping = true;
        try {
          await sleep(
            Math.min(
              ready,
              background && this.sent.length
                ? this.sent[0] + windowMs + 1
                : Infinity,
              next.deadline,
              this.background[0]?.deadline ?? Infinity,
            ) - now,
          );
        } finally {
          this.sleeping = false;
        }
        continue;
      }
      this.sent.push(now);
      if (background) this.backgroundSent.push(now);
      (this.interactive.shift() ?? this.background.shift())?.resolve();
    }
  }
}

export const tmdbLimiter = new TmdbLimiter();
