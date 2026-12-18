import { isConnectionReset } from "../../lib/connection-reset";
import { mayReadProvider } from "../../providers/availability";
import {
  isProviderId,
  PROVIDER_IDS,
  type ProviderId,
} from "@stremlist/shared/providers";
import type { CanaryResult } from "./canaries";
import { checkPagination, checkPoster } from "./media-contract";
import { ContractMismatch } from "./contract-mismatch";

async function check(
  provider: ProviderId,
  type: string,
  run: () => Promise<void>,
) {
  const base = { type, provider, ref: "reference", min: 1 };
  try {
    const [upstream] = type.split(":");
    if (isProviderId(upstream) && !(await mayReadProvider(upstream)))
      return {
        ...base,
        status: "skipped",
        reason: "Provider disabled",
      } satisfies CanaryResult;
    await run();
    return { ...base, status: "ok", entries: 1 } satisfies CanaryResult;
  } catch (error) {
    return {
      ...base,
      status: "failed",
      transient: true,
      error:
        error instanceof ContractMismatch
          ? error.message
          : isConnectionReset(error)
            ? "ECONNRESET"
            : "Provider read failed",
    } satisfies CanaryResult;
  }
}

/** The provider selects an existing heartbeat. The type identifies the failing API. */
export async function runContracts(
  providers: readonly ProviderId[] = PROVIDER_IDS,
) {
  const checks = [];
  if (providers.includes("trakt"))
    checks.push(check("trakt", "trakt:pagination-contract", checkPagination));
  if (providers.includes("imdb"))
    checks.push(check("imdb", "tmdb:poster-contract", checkPoster));
  return Promise.all(checks);
}
