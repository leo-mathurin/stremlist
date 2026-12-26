import type { QueuedAnswer } from "@stremlist/shared/provider-queue";
import type { ProviderId } from "@stremlist/shared/providers";
import type { SourceBusyError } from "../providers/types";

/** The answer of a read that waits its turn in the Provider's queue. */
export function queuedAnswer(error: SourceBusyError, provider: ProviderId) {
  return {
    ok: false,
    reason: "queued",
    provider,
    waitMs: error.waitMs,
    retryMs: error.retryMs ?? Math.min(error.waitMs, 5_000),
    ticket: error.ticket,
  } satisfies QueuedAnswer;
}
