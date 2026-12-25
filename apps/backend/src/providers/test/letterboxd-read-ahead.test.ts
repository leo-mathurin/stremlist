import { delay, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { untilSettled } from "../../test/helpers/clock.test-utils";
import {
  FakeLetterboxd,
  letterboxdFilmPage,
  letterboxdPage,
} from "../../test/helpers/letterboxd.test-utils";
import {
  callRpc,
  db,
  resetRpc,
  rpcCalls,
  rpcHandlers,
} from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import {
  letterboxdGate,
  letterboxdGateRpcs,
} from "../../test/helpers/supabase/letterboxd-gate-rpcs";
import { FakeWikidata } from "../../test/helpers/wikidata.test-utils";
import { forgetResolvedIds, resolveEntries } from "../../titles/resolver";
import { letterboxdProvider } from "../letterboxd";
import { readQueue, withReadPriority } from "../read-priority";

const server = useMswServer();
const background = useBackgroundTasks();
const letterboxd = new FakeLetterboxd();
const wikidata = new FakeWikidata();

const LIST = "users/alice/lists/big";
const URL = "https://letterboxd.com/alice/list/big/";
const context = { connection: null };
const traffic = { open: 0, most: 0 };

function pageUrl(page: number) {
  return page === 1 ? URL : `${URL}page/${page}/`;
}

function serveList(pages: number, { shown = pages } = {}) {
  for (let page = 1; page <= pages; page++) {
    const next = page < pages ? `/alice/list/big/page/${page + 1}/` : undefined;
    const html = letterboxdPage([page], next).replace(
      "</body>",
      `<div class="paginate-pages"><a href="/alice/list/big/page/${shown}/">${shown}</a></div></body>`,
    );
    letterboxd.serve(pageUrl(page), async () => {
      traffic.open += 1;
      traffic.most = Math.max(traffic.most, traffic.open);
      await delay(page % 2 === 0 ? 300 : 200);
      traffic.open -= 1;
      return new HttpResponse(html);
    });
  }
}

async function takeSlots(count: number, priority = "later") {
  for (let index = 0; index < count; index++)
    await callRpc("letterboxd_take_turn", {
      p_target: 40,
      p_priority: priority,
    });
}

function filmNumbers(result: { entries: { title?: string }[] }) {
  return result.entries.map(({ title }) => Number(title?.split(" ")[1]));
}

function numbers(count: number) {
  return Array.from({ length: count }, (_, index) => index + 1);
}

let day = Date.parse("2026-11-05T18:00:00Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(day);
  day += 24 * 60 * 60_000;
  vi.stubEnv("LETTERBOXD_MAX_RPS", "40");
  resetR2();
  db.reset();
  resetRpc();
  letterboxd.reset();
  wikidata.reset();
  forgetResolvedIds();
  traffic.open = 0;
  traffic.most = 0;
  server.use(...letterboxd.handlers, wikidata.handler);
  return () => {
    vi.unstubAllEnvs();
  };
});

describe("Letterboxd pages read ahead", () => {
  it("reads up to 6 pages at once and keeps the list's order", async () => {
    serveList(20);
    const startedAt = Date.now();
    const result = await untilSettled(
      letterboxdProvider.fetchSource(LIST, context),
    );
    expect(result.complete).toBe(true);
    expect(filmNumbers(result)).toEqual(numbers(20));
    expect(traffic.most).toBe(6);
    expect(letterboxd.urls.toSorted()).toEqual(
      numbers(20).map(pageUrl).toSorted(),
    );
    expect(Date.now() - startedAt).toBeLessThan(2_500);
  });

  it("sends every page through the shared gate", async () => {
    serveList(12);
    await untilSettled(letterboxdProvider.fetchSource(LIST, context));
    const turns = rpcCalls.filter(
      ({ name }) => name === "letterboxd_take_turn",
    );
    expect(turns).toHaveLength(12);
  });

  it("goes back to one page at a time when no slot is free", async () => {
    serveList(8);
    const first = letterboxd.pages.get(pageUrl(1));
    if (typeof first !== "function") throw new Error("expected a page");
    letterboxd.serve(pageUrl(1), async (request) => {
      const answer = await first(request);
      await takeSlots(100);
      return answer;
    });
    const result = await untilSettled(
      withReadPriority(
        "interactive",
        () => letterboxdProvider.fetchSource(LIST, context),
        readQueue({ maxWaitMs: 60_000 }),
      ),
    );
    expect(filmNumbers(result)).toEqual(numbers(8));
    expect(traffic.most).toBe(1);
    expect(letterboxd.urls).toHaveLength(8);
  });

  it("starts no page after one fails, and never asks for a page twice", async () => {
    serveList(40);
    letterboxd.fail(pageUrl(3), 503);
    await expect(
      untilSettled(letterboxdProvider.fetchSource(LIST, context)),
    ).rejects.toMatchObject({ reason: "unavailable" });
    await vi.advanceTimersByTimeAsync(5_000);
    await background.settle();
    expect(letterboxd.urls.length).toBeLessThanOrEqual(8);
    expect(new Set(letterboxd.urls).size).toBe(letterboxd.urls.length);
    expect(letterboxdGate()?.haltedAt).toBeNull();
  });

  it("resumes after a failure without reading its pages again", async () => {
    serveList(10);
    letterboxd.fail(pageUrl(4), 503);
    await expect(
      untilSettled(letterboxdProvider.fetchSource(LIST, context)),
    ).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5_000);
    const before = letterboxd.urls.filter((url) => url !== pageUrl(4));
    serveList(10);
    const result = await untilSettled(
      letterboxdProvider.fetchSource(LIST, context),
    );
    expect(filmNumbers(result)).toEqual(numbers(10));
    for (const url of before)
      expect(letterboxd.urls.filter((sent) => sent === url)).toHaveLength(1);
  });

  it("keeps background refreshes at one page at a time", async () => {
    serveList(10);
    const result = await untilSettled(
      withReadPriority("background", () =>
        letterboxdProvider.fetchSource(LIST, context),
      ),
    );
    expect(filmNumbers(result)).toEqual(numbers(10));
    expect(traffic.most).toBe(1);
  });

  it("stops at the last page when the list became shorter", async () => {
    serveList(4, { shown: 5 });
    letterboxd.fail(pageUrl(5), 404);
    const result = await untilSettled(
      letterboxdProvider.fetchSource(LIST, context),
    );
    expect(result.complete).toBe(true);
    expect(filmNumbers(result)).toEqual(numbers(4));
  });

  it("stops when the refresh is cancelled", async () => {
    serveList(40);
    const controller = new AbortController();
    const read = withReadPriority(
      "interactive",
      () => letterboxdProvider.fetchSource(LIST, context),
      readQueue({ maxWaitMs: 60_000 }, controller.signal),
    );
    const outcome = read.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(600);
    controller.abort();
    await untilSettled(outcome);
    const sent = letterboxd.urls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(letterboxd.urls.length).toBe(sent);
    expect(sent).toBeLessThan(20);
    expect(await outcome).toMatchObject({ name: "AbortError" });
  });

  it("sends nothing for pages that wait for the gate when the refresh is cancelled", async () => {
    serveList(10);
    const controller = new AbortController();
    const takeTurn = letterboxdGateRpcs.letterboxd_take_turn;
    rpcHandlers.set("letterboxd_take_turn", (args) => {
      if (args.p_priority === "background") controller.abort();
      return takeTurn(args);
    });
    const read = withReadPriority(
      "interactive",
      () => letterboxdProvider.fetchSource(LIST, context),
      readQueue({ maxWaitMs: 60_000 }, controller.signal),
    ).catch((error: unknown) => error);
    await untilSettled(read);
    await untilSettled(background.settle());
    expect(letterboxd.urls).toEqual([pageUrl(1)]);
  });

  it("keeps the server awake until the pages ahead of a failure are done", async () => {
    serveList(10);
    letterboxd.fail(pageUrl(2), 503);
    await expect(
      untilSettled(letterboxdProvider.fetchSource(LIST, context)),
    ).rejects.toThrow();
    expect(traffic.open).toBeGreaterThan(0);
    await untilSettled(background.settle());
    expect(traffic.open).toBe(0);
  });
});

describe("Letterboxd film links read in parallel", () => {
  function serveFilms(count: number, failing?: number) {
    for (const film of numbers(count)) {
      letterboxd.serve(
        `https://letterboxd.com/film/film-${film}/`,
        async () => {
          traffic.open += 1;
          traffic.most = Math.max(traffic.most, traffic.open);
          await delay(240);
          traffic.open -= 1;
          return film === failing
            ? new HttpResponse(null, { status: 503 })
            : new HttpResponse(letterboxdFilmPage(`tt${film}`));
        },
      );
    }
    return numbers(count).map((film) => ({
      externalIds: {
        letterboxd: { uid: `film:${film}`, slug: `film-${film}` },
      },
    }));
  }

  it("finds the IDs of 100 films within the time budget", async () => {
    const entries = serveFilms(100);
    const result = await untilSettled(
      resolveEntries(letterboxdProvider, entries),
    );
    expect(result.deferred).toBe(0);
    expect(result.resolved.map(({ imdbId }) => imdbId)).toEqual(
      numbers(100).map((film) => `tt${film}`),
    );
    expect(traffic.most).toBe(6);
  });

  it("reads each film once, one at a time, when no slot is free", async () => {
    const entries = serveFilms(12);
    await takeSlots(75);
    const result = await untilSettled(
      withReadPriority(
        "interactive",
        () => resolveEntries(letterboxdProvider, entries),
        readQueue({ maxWaitMs: 60_000 }),
      ),
    );
    expect(result.resolved).toHaveLength(12);
    expect(letterboxd.urls).toHaveLength(12);
    expect(traffic.most).toBe(1);
  });

  it("starts no film after one fails, keeps the others and retries it later", async () => {
    const entries = serveFilms(30, 2);
    const result = await untilSettled(
      resolveEntries(letterboxdProvider, entries),
    );
    expect(letterboxd.urls).toHaveLength(6);
    expect(result.resolved).toHaveLength(5);
    expect(result.deferred).toBe(25);
    const rows = db.getTable("title_id_map");
    expect(rows).toHaveLength(5);
    expect(rows.every((row) => typeof row.imdb_id === "string")).toBe(true);

    serveFilms(30);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const retry = await untilSettled(
      resolveEntries(letterboxdProvider, entries),
    );
    expect(retry.resolved).toHaveLength(30);
  });
});
