import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import app from "../index";
import {
  createContractsMonitor,
  REQUIRED_CONTRACT_CHECKS,
} from "../routes/api/monitor";
import { runContracts } from "../services/monitor/contracts";
import { canaryResultSchema } from "../services/monitor/canaries";
import { errorBody, readJson } from "./helpers/json";

const KEY = "contracts-test-key";
const AUTH = `Bearer ${KEY}`;
const body = z.object({
  ok: z.boolean(),
  passed: z.array(z.string()),
  failed: z.array(z.string()),
});
const okRows = REQUIRED_CONTRACT_CHECKS.map((type) => ({
  type,
  status: "ok" as const,
}));
const get = (
  runner: Parameters<typeof createContractsMonitor>[0],
  auth?: string,
) =>
  createContractsMonitor(runner).request("/monitor/contracts", {
    headers: auth ? { Authorization: auth } : undefined,
  });

describe("GET /monitor/contracts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("rejects unset, missing, or wrong PROVIDER_CONTRACTS_KEY", async () => {
    let calls = 0;
    const counted = () => {
      calls += 1;
      return Promise.resolve(okRows);
    };
    vi.stubEnv("PROVIDER_CONTRACTS_KEY", "");
    vi.stubEnv("CRON_SECRET", KEY);
    const mounted = await app.request("/monitor/contracts", {
      headers: { Authorization: AUTH },
    });
    expect(mounted.status).toBe(401);
    expect(mounted.headers.get("Cache-Control")).toBe("no-store");
    expect(await readJson(mounted, errorBody)).toEqual({
      error: "Unauthorized",
    });

    vi.stubEnv("PROVIDER_CONTRACTS_KEY", KEY);
    expect((await get(counted)).status).toBe(401);
    expect((await get(counted, "Bearer wrong-key")).status).toBe(401);
    expect(calls).toBe(0);
  });

  it("requires exactly the checks scheduled by the real runner", async () => {
    vi.stubEnv("DISABLED_PROVIDERS", "trakt,simkl,mdblist");
    vi.stubEnv("CONTRACT_STREMIO_AUTH_KEY", "");
    vi.stubEnv("TMDB_API_KEY", "");
    vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
    const results = await runContracts();
    expect(results.map((r) => r.type).sort()).toEqual(
      [...REQUIRED_CONTRACT_CHECKS].sort(),
    );
    expect(results.filter((r) => r.status === "skipped")).toHaveLength(4);
  });

  it("returns 200 only when all 6 required checks succeed", async () => {
    vi.stubEnv("PROVIDER_CONTRACTS_KEY", KEY);
    const trakt = canaryResultSchema.parse({
      type: "trakt:history-contract",
      provider: "trakt",
      status: "ok",
      ref: "me/history",
      entries: 1,
      min: 1,
    });
    const res = await get(
      () => Promise.resolve([trakt, ...okRows.slice(1)]),
      AUTH,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await readJson(res, body)).toEqual({
      ok: true,
      passed: [...REQUIRED_CONTRACT_CHECKS],
      failed: [],
    });
  });

  it("returns 502 with only short check names on failure, omission, or throw", async () => {
    vi.stubEnv("PROVIDER_CONTRACTS_KEY", KEY);
    const leak = "upstream token=leaked-provider-error";
    const rows = [
      okRows[0],
      { type: okRows[1].type, status: "failed" as const, error: leak },
      { type: okRows[2].type, status: "skipped" as const, reason: leak },
      { type: okRows[3].type, status: "not_covered" as const, reason: leak },
      okRows[4],
    ];
    const partial = await get(() => Promise.resolve(rows), AUTH);
    expect(partial.status).toBe(502);
    expect(partial.headers.get("Cache-Control")).toBe("no-store");
    expect(await partial.clone().text()).not.toContain(leak);
    expect(await readJson(partial, body)).toEqual({
      ok: false,
      passed: [okRows[0].type, okRows[4].type],
      failed: [okRows[1].type, okRows[2].type, okRows[3].type, okRows[5].type],
    });

    const thrown = await get(() => Promise.reject(new Error(leak)), AUTH);
    expect(thrown.status).toBe(502);
    expect(await thrown.clone().text()).not.toContain(leak);
    expect(await readJson(thrown, body)).toEqual({
      ok: false,
      passed: [],
      failed: [...REQUIRED_CONTRACT_CHECKS],
    });
  });
});
