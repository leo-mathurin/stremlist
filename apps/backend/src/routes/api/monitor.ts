import type { ProviderId } from "@stremlist/shared/providers";
import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { monitorBlocker } from "../../providers/availability";
import { HttpError, providerFetch } from "../../providers/http";
import { isOutageFailure, recordProviderProbe } from "../../providers/outages";
import { getProvider, isProviderEnabled } from "../../providers/registry";
import type { StatusPageState } from "../../providers/status-pages";
import {
  readStatusPage,
  STATUS_PAGE_PROVIDERS,
} from "../../providers/status-pages";
import { SIMKL_API } from "../../providers/simkl/api";
import { revokePendingPlexGrants } from "../../services/plex-grants";
import { scheduleBackgroundTask } from "../../lib/background";
import { failureMessage } from "../../lib/connection-reset";
import { isHeartbeatUrl } from "../../lib/heartbeat";
import type { CanaryResult } from "../../services/monitor/canaries";
import { runContracts } from "../../services/monitor/contracts";
import {
  claimListChecks,
  lastListChecks,
  providerHeartbeatUrl,
  runListChecks,
} from "../../services/monitor/list-checks";

function env(name: string) {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

function clientId(provider: ProviderId) {
  return getProvider(provider).oauth?.clientId();
}

type ProbeRead = () => Promise<number>;

function sourceRead(provider: ProviderId, ref: string) {
  return async () => {
    const snapshot = await getProvider(provider).fetchSource(ref, {
      connection: null,
      forceRefresh: true,
    });
    return snapshot.entries.length;
  };
}

function serviceRead(url: string) {
  return async () => {
    const response = await providerFetch(url, {
      retryOn429: false,
      timeoutMs: 10_000,
    });
    if (response.status >= 500 || response.status === 429) {
      throw new HttpError(
        response.status,
        await response.text().catch(() => ""),
        url,
      );
    }
    return 0;
  };
}

const PROBES: {
  provider: ProviderId;
  read: () => ProbeRead | undefined;
}[] = [
  {
    provider: "imdb",
    read: () => {
      const ref = env("MONITOR_IMDB_USER_ID");
      return ref ? sourceRead("imdb", ref) : undefined;
    },
  },
  {
    provider: "letterboxd",
    read: () =>
      sourceRead(
        "letterboxd",
        env("MONITOR_LETTERBOXD_REF") ??
          "users/official/lists/letterboxds-top-500-films",
      ),
  },
  {
    provider: "justwatch",
    read: () => {
      const ref = env("MONITOR_JUSTWATCH_REF");
      return ref ? sourceRead("justwatch", ref) : undefined;
    },
  },
  {
    provider: "senscritique",
    read: () => {
      const ref = env("MONITOR_SENSCRITIQUE_REF");
      return ref ? sourceRead("senscritique", ref) : undefined;
    },
  },
  {
    provider: "trakt",
    read: () =>
      clientId("trakt")
        ? sourceRead("trakt", env("MONITOR_TRAKT_REF") ?? "trending")
        : undefined,
  },
  {
    provider: "simkl",
    read: () => {
      const id = clientId("simkl");
      if (!id) return undefined;
      const url = new URL("/search/id", SIMKL_API);
      url.searchParams.set("imdb", "tt0111161");
      url.searchParams.set("client_id", id);
      return serviceRead(url.toString());
    },
  },
  {
    provider: "mdblist",
    read: () =>
      clientId("mdblist")
        ? serviceRead("https://api.mdblist.com/lists/top")
        : undefined,
  },
  {
    provider: "bingers",
    read: () =>
      clientId("bingers")
        ? serviceRead("https://api.bingers.app/v1/me")
        : undefined,
  },
];

type ProbeResult =
  | { provider: ProviderId; ok: true; entries: number }
  | {
      provider: ProviderId;
      ok: false;
      outage: boolean;
      unavailable: boolean;
      error: string;
    };

async function runProbe(provider: ProviderId, read: ProbeRead) {
  const blocker = await monitorBlocker(provider);
  try {
    if (blocker) throw new Error(blocker.error);
    return { provider, ok: true, entries: await read() } satisfies ProbeResult;
  } catch (err) {
    const error = failureMessage(err);
    console.error(`${provider} monitor check failed:`, error);
    const unavailable =
      blocker?.unavailable ??
      (await monitorBlocker(provider))?.unavailable ??
      false;
    return {
      provider,
      ok: false,
      outage: isOutageFailure(err),
      unavailable,
      error,
    } satisfies ProbeResult;
  }
}

async function recordOutage(
  provider: ProviderId,
  probe: ProbeResult | undefined,
  page: StatusPageState | null,
) {
  if (page === "down")
    return recordProviderProbe(provider, {
      ok: false,
      error: `The ${provider} status page reports an outage`,
      immediate: true,
    });
  if (probe?.ok) return recordProviderProbe(provider, { ok: true });
  if (probe?.outage)
    return recordProviderProbe(provider, { ok: false, error: probe.error });
  if (page === "up") return recordProviderProbe(provider, { ok: true });
}

export const REQUIRED_CONTRACT_CHECKS = [
  "trakt:history-contract",
  "simkl:history-contract",
  "mdblist:history-contract",
  "stremio:history-contract",
  "trakt:pagination-contract",
  "tmdb:poster-contract",
] as const;

function isContractsAuthorized(header: string | undefined) {
  const key = env("PROVIDER_CONTRACTS_KEY");
  if (!key || !header) return false;
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${key}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createContractsMonitor(
  executeContracts: () => Promise<
    readonly Pick<CanaryResult, "type" | "status">[]
  > = runContracts,
) {
  return new Hono().get("/monitor/contracts", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!isContractsAuthorized(c.req.header("Authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const results = await Promise.resolve()
      .then(executeContracts)
      .catch(() => []);
    const passed = REQUIRED_CONTRACT_CHECKS.filter((name) => {
      const hits = results.filter((result) => result.type === name);
      return hits.length > 0 && hits.every((result) => result.status === "ok");
    });
    const failed = REQUIRED_CONTRACT_CHECKS.filter(
      (name) => !passed.includes(name),
    );
    const ok = failed.length === 0;
    return c.json({ ok, passed, failed }, ok ? 200 : 502);
  });
}

/**
 * The uptime check: probes each Provider, reads the official status pages
 * and records outages for the configure page. At most once in 10 minutes,
 * one call also starts the list checks after its answer: they report each
 * Provider to Better Stack. The answer gives the last run of the list
 * checks.
 */
const monitor = new Hono().get("/monitor", async (c) => {
  const authHeader = c.req.header("Authorization");
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const [checks, claimed] = await Promise.all([
    Promise.all(
      PROBES.map(async ({ provider, read: readOf }) => {
        const read = readOf();
        const [probe, page] = await Promise.all([
          read ? runProbe(provider, read) : undefined,
          STATUS_PAGE_PROVIDERS.includes(provider) &&
          isProviderEnabled(provider)
            ? readStatusPage(provider)
            : null,
        ]);
        await recordOutage(provider, probe, page);
        return { provider, probe, page };
      }),
    ),
    claimListChecks(),
  ]);
  const results = checks.flatMap(({ probe }) => (probe ? [probe] : []));
  if (claimed) {
    scheduleBackgroundTask(() => revokePendingPlexGrants());
    scheduleBackgroundTask(() => runListChecks(results));
  }
  const statusPages = Object.fromEntries(
    checks
      .filter(({ provider }) => STATUS_PAGE_PROVIDERS.includes(provider))
      .map(({ provider, page }) => [provider, page]),
  );
  const ok = results.every((result) => result.ok || result.unavailable);
  const unmonitoredFailure = results.some((result) => {
    if (result.ok || result.unavailable) return false;
    const heartbeat = providerHeartbeatUrl(result.provider);
    return !heartbeat || !isHeartbeatUrl(heartbeat);
  });
  const listChecks = { started: claimed, last: await lastListChecks() };
  return c.json(
    { ok, results, statusPages, listChecks },
    unmonitoredFailure ? 502 : 200,
  );
});

monitor.route("", createContractsMonitor());

export default monitor;
