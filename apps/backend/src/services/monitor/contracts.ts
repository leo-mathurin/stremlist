import { isConnectionReset } from "../../lib/connection-reset";
import { isProviderAvailable } from "../../providers/availability";
import {
  isProviderId,
  PROVIDER_IDS,
  type ProviderId,
} from "@stremlist/shared/providers";
import { checkHistory, checkStremio } from "./history-contract";
import { getConnectionAccess } from "../connections";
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
    if (isProviderId(upstream) && !(await isProviderAvailable(upstream)))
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

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new ContractMismatch("Missing contract configuration");
  return value;
}

async function connected(provider: "trakt" | "simkl") {
  const id = required(`CONTRACT_${provider.toUpperCase()}_ACCOUNT_ID`);
  const connection = await getConnectionAccess(id, provider, {
    throwOnReadError: true,
  });
  if (!connection) throw new ContractMismatch("Test account disconnected");
  await checkHistory(connection);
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
  if (providers.includes("trakt")) {
    checks.push(
      check("trakt", "trakt:history-contract", () => connected("trakt")),
    );
    checks.push(
      check("trakt", "stremio:history-contract", () =>
        checkStremio(required("CONTRACT_STREMIO_AUTH_KEY")),
      ),
    );
  }
  if (providers.includes("simkl"))
    checks.push(
      check("simkl", "simkl:history-contract", () => connected("simkl")),
    );
  if (providers.includes("mdblist"))
    checks.push(
      check("mdblist", "mdblist:history-contract", () =>
        checkHistory(required("CONTRACT_MDBLIST_API_KEY")),
      ),
    );
  return Promise.all(checks);
}
