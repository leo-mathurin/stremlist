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

const DEFAULT_LIMIT = 30;
const BACKGROUND_LIMIT = 20;
const MAX_QUEUE = 120;
const BACKGROUND_WAIT_MS = 15_000;

interface Waiter {
  interactiveUntil: number;
  deadline: number;
  resolve: () => void;
  reject: (error: TmdbRateLimitedError) => void;
}

/**
 * Per-instance rolling-window TMDB rate limiter shared by every TMDB endpoint
 * and retry:
 * - Enforces at most `limit` requests per rolling `windowMs` (30/s by default).
 * - Background work is capped at `backgroundLimit` per rolling window (20/s)
 *   at dispatch time so interactive requests retain reserved headroom.
 * - Interactive waiters whose `withinBudget` deadline expires are demoted to
 *   the background queue with a 15 s deadline.
 * - HTTP 429 pauses dispatch for `Retry-After`, drops background waiters, and
 *   fast-fails interactive waiters whose deadline falls within the cooldown.
 */
export class TmdbLimiter {
  private readonly budgets = new AsyncLocalStorage<number>();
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
      backgroundLimit?: number;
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

  private releaseExpired(now: number) {
    for (let i = 0; i < this.interactive.length;) {
      const waiter = this.interactive[i];
      if (waiter.interactiveUntil > now) {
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
        waiter.deadline = now + BACKGROUND_WAIT_MS;
        this.background.push(waiter);
      }
    }
  }

  acquire() {
    const now = this.now();
    const interactiveUntil = this.priorityUntil();
    const background = interactiveUntil <= now;
    const queue = background ? this.background : this.interactive;
    if (queue.length >= MAX_QUEUE) this.releaseExpired(now);
    const deadline =
      now +
      (background
        ? BACKGROUND_WAIT_MS
        : (this.options.interactiveMaxWaitMs ?? 5000));
    if (this.blockedUntil > (background ? now : deadline)) {
      return Promise.reject(
        new TmdbRateLimitedError("cooldown", this.blockedUntil - now),
      );
    }
    if (queue.length >= MAX_QUEUE) {
      return Promise.reject(new TmdbRateLimitedError("saturated"));
    }
    return new Promise<void>((resolve, reject) => {
      queue.push({ interactiveUntil, deadline, resolve, reject });
      void this.drain();
    });
  }

  onRateLimited(retryAfterMs: number | null) {
    const now = this.now();
    const until = now + Math.max(500, retryAfterMs ?? 1000);
    this.blockedUntil = Math.max(this.blockedUntil, until);
    this.releaseExpired(now);
    for (const waiter of this.background.splice(0)) {
      waiter.reject(
        new TmdbRateLimitedError("cooldown", this.blockedUntil - now),
      );
    }
    for (let i = 0; i < this.interactive.length;) {
      const waiter = this.interactive[i];
      if (waiter.deadline <= this.blockedUntil) {
        this.interactive.splice(i, 1);
        waiter.reject(
          new TmdbRateLimitedError("cooldown", this.blockedUntil - now),
        );
      } else {
        i++;
      }
    }
  }

  private async drain() {
    const limit = this.options.limit ?? DEFAULT_LIMIT;
    const windowMs = this.options.windowMs ?? 1000;
    const backgroundLimit = Math.min(
      limit,
      this.options.backgroundLimit ?? BACKGROUND_LIMIT,
    );
    const sleep =
      this.options.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        }));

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
        background && this.backgroundSent.length >= backgroundLimit
          ? this.backgroundSent[0] + windowMs + 1
          : now,
      );
      if (ready > now) {
        if (this.sleeping) return;
        this.sleeping = true;
        try {
          const nextExpiry = Math.min(
            ...this.interactive.map((waiter) => waiter.interactiveUntil),
            Infinity,
          );
          await sleep(
            Math.max(
              1,
              Math.min(
                ready,
                nextExpiry,
                background && this.sent.length
                  ? this.sent[0] + windowMs + 1
                  : Infinity,
                next.deadline,
                this.background[0]?.deadline ?? Infinity,
              ) - now,
            ),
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
