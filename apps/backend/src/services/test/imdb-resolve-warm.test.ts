import { http } from "msw";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { imdbProvider } from "../../providers/imdb";
import { currentReadPriority } from "../../providers/read-priority";
import type { ProviderAdapter, SourceSnapshot } from "../../providers/types";
import { SourceUnavailableError } from "../../providers/types";
import { movie } from "../../test/helpers/account.fixture";
import {
  FakeImdb,
  IMDB_GRAPHQL,
  imdbRequest,
} from "../../test/helpers/imdb.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  beforeImdbSnapshot,
  clearPublicSourceReads,
  forgetPublicImdbSource,
  MAX_CONCURRENT_RESOLVE_WARMS,
  MAX_QUEUED_RESOLVE_WARMS,
  readCatalogSource,
  warmPublicImdbSource,
} from "../public-source-reads";
import { resolveSourceLink } from "../source-links";

const server = useMswServer();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(id: string) {
  return { entries: [{ imdbId: id, meta: movie(id) }], complete: true };
}

function makeImdbAdapter(fetchImpl: ProviderAdapter["fetchSource"]) {
  return {
    id: "imdb",
    freshnessMs: 60_000,
    validateSource: async (ref: string) => ({ ok: true as const, ref }),
    fetchSource: fetchImpl,
  } satisfies ProviderAdapter;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("public IMDb resolve background warm-up", () => {
  afterEach(() => {
    clearPublicSourceReads();
  });

  it.each([
    ["ls123456789", "list/ls123456789/", "ListPage"],
    ["ur987654321", "user/ur987654321/watchlist/", "WatchListPage"],
  ])(
    "returns %s without waiting for its shared IMDb read",
    async (ref, path, operation) => {
      const gate = deferred<void>();
      const started = deferred<void>();
      const imdb = new FakeImdb();
      imdb.lists.set(ref, [movie("tt0111161")]);
      imdb.watchlists.set(ref, [movie("tt0111161")]);
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { operationName } = imdbRequest.parse(
            await request.clone().json(),
          );
          if (operationName === operation) {
            started.resolve();
            await gate.promise;
          }
          return imdb.answer(request);
        }),
      );
      expect(
        await resolveSourceLink("https://www.imdb.com/" + path, null),
      ).toMatchObject({ ok: true, sourceRef: ref });
      await started.promise;
      const read = () =>
        readCatalogSource(imdbProvider, ref, { connection: null });
      const joined = read();
      gate.resolve();
      expect((await joined).entries[0]?.imdbId).toBe("tt0111161");
      expect(await read()).toBe(await joined);
      expect(imdb.requestsOf(operation)).toHaveLength(1);
    },
  );

  it("skips charts and ratings", () => {
    expect(warmPublicImdbSource(imdbProvider, "imdb:top-rated-movies")).toBe(
      false,
    );
    expect(warmPublicImdbSource(imdbProvider, "ur1234567/ratings")).toBe(false);
  });

  it("runs background warm-up with background priority, deduplicates by ref, and enforces concurrency and queue bounds", async () => {
    const gates = new Map<
      string,
      ReturnType<typeof deferred<SourceSnapshot>>
    >();
    const priorities: string[] = [];
    let active = 0;
    let peakActive = 0;

    const adapter = makeImdbAdapter(async (ref) => {
      priorities.push(currentReadPriority());
      active++;
      peakActive = Math.max(peakActive, active);
      const gate = deferred<SourceSnapshot>();
      gates.set(ref, gate);
      try {
        return await gate.promise;
      } finally {
        active--;
      }
    });

    expect(warmPublicImdbSource(adapter, "ls1000001")).toBe(true);
    expect(warmPublicImdbSource(adapter, "ls1000001")).toBe(false);

    const maxPending = MAX_CONCURRENT_RESOLVE_WARMS + MAX_QUEUED_RESOLVE_WARMS;
    for (let i = 2; i <= maxPending; i++) {
      expect(warmPublicImdbSource(adapter, `ls100000${i}`)).toBe(true);
    }
    expect(warmPublicImdbSource(adapter, "ls9999999")).toBe(false);

    await flush();
    expect(peakActive).toBe(MAX_CONCURRENT_RESOLVE_WARMS);
    expect(gates.size).toBe(MAX_CONCURRENT_RESOLVE_WARMS);
    expect(priorities).toEqual(
      Array(MAX_CONCURRENT_RESOLVE_WARMS).fill("background"),
    );

    for (let i = 1; i <= maxPending; i++) {
      const ref = `ls100000${i}`;
      while (!gates.has(ref)) await flush();
      gates.get(ref)?.resolve(makeSnapshot(`tt000000${i}`));
      await flush();
    }
    expect(peakActive).toBe(MAX_CONCURRENT_RESOLVE_WARMS);
  });

  it("does not fail a concurrent save when background warm-up hits a temporary error", async () => {
    const firstGate = deferred<SourceSnapshot>();
    let calls = 0;
    const priorities: string[] = [];

    const adapter = makeImdbAdapter(async () => {
      calls++;
      priorities.push(currentReadPriority());
      if (calls === 1) return firstGate.promise;
      return makeSnapshot("tt0468569");
    });

    expect(warmPublicImdbSource(adapter, "ls2000001")).toBe(true);
    await flush();
    expect(calls).toBe(1);

    const savePromise = readCatalogSource(adapter, "ls2000001", {
      connection: null,
    });

    firstGate.reject(new Error("HTTP 503 temporary upstream error"));

    const snapshot = await savePromise;
    expect(snapshot.entries[0]?.imdbId).toBe("tt0468569");
    expect(calls).toBe(2);
    expect(priorities).toEqual(["background", "interactive"]);
  });

  it("prevents reuse on explicit refusal and never lets an in-flight read resurrect a forgotten list", async () => {
    const gate = deferred<SourceSnapshot>();
    let calls = 0;

    const adapter = makeImdbAdapter(async () => {
      calls++;
      if (calls === 1) return gate.promise;
      throw new SourceUnavailableError("private", "This IMDb list is private.");
    });

    expect(warmPublicImdbSource(adapter, "ls3000001")).toBe(true);
    await flush();
    expect(calls).toBe(1);

    const joined = readCatalogSource(adapter, "ls3000001", {
      connection: null,
    });
    forgetPublicImdbSource("ls3000001");

    gate.resolve(makeSnapshot("tt0133093"));
    await expect(joined).rejects.toMatchObject({ reason: "private" });

    await expect(
      readCatalogSource(adapter, "ls3000001", { connection: null }),
    ).rejects.toThrow("This IMDb list is private.");
    expect(calls).toBe(2);

    expect(warmPublicImdbSource(adapter, "ls3000001")).toBe(false);
  });

  it("preserves explicit private refusal for a concurrent save joining a background warm", async () => {
    const gate = deferred<SourceSnapshot>();
    let calls = 0;

    const adapter = makeImdbAdapter(async () => {
      calls++;
      return gate.promise;
    });

    expect(warmPublicImdbSource(adapter, "ls3000002")).toBe(true);
    await flush();

    const savePromise = readCatalogSource(adapter, "ls3000002", {
      connection: null,
    });
    gate.reject(
      new SourceUnavailableError("private", "This IMDb list is private."),
    );

    await expect(savePromise).rejects.toThrow("This IMDb list is private.");
    expect(calls).toBe(1);
  });

  it("does not block native sort when an abandoned background warm is still in-flight", async () => {
    const slowWarm = deferred<SourceSnapshot>();
    const adapter = makeImdbAdapter(() => slowWarm.promise);

    expect(warmPublicImdbSource(adapter, "ls4000001")).toBe(true);
    await flush();

    const sortedResult = await beforeImdbSnapshot(
      "ls4000001",
      async () => "sorted-page-ready",
      adapter,
    );
    expect(sortedResult).toBe("sorted-page-ready");

    slowWarm.resolve(makeSnapshot("tt0109830"));
    await flush();
  });
});
