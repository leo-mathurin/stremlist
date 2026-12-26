import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect } from "vite-plus/test";
import { forgetAccountContextCache } from "../../services/account-context";
import { forgetLastFetchedThrottle } from "../../services/accounts";
import { forgetEnrichedTitles } from "../../titles/enrich";
import { forgetResolvedIds } from "../../titles/resolver";
import { resetPosterMemory } from "../../titles/title-posters";
import { resetTranslationMemory } from "../../titles/title-translations";
import { r2Handlers } from "./r2.test-utils";
import { callRpc, db, postgrestRequests, rpcCalls } from "./mock-supabase";
import { postgrestHandlers } from "./supabase/postgrest";

const unexpected: string[] = [];

/**
 * Records a request that the test did not set up an answer for, so that the
 * test fails after it ends, and answers it with a network error. The fake
 * APIs call it for a path or operation that the test did not configure. A
 * test that wants an error answer configures it explicitly.
 */
export function unexpectedRequest(request: Request, reason?: string) {
  const line = `${request.method} ${request.url}`;
  unexpected.push(reason === undefined ? line : `${line}: ${reason}`);
  return HttpResponse.error();
}

/** One request that a fake Provider API received. */
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  token: string | null;
  body: unknown;
}

export async function readFakeRequest(request: Request) {
  const url = new URL(request.url);
  const raw = request.method === "GET" ? "" : await request.text();
  const body: unknown = raw ? JSON.parse(raw) : null;
  return {
    method: request.method,
    path: url.pathname,
    query: url.searchParams,
    token:
      request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
    body,
  } satisfies FakeRequest;
}

/** A configured answer: the JSON body, or only the status without one. */
export function statusAnswer(answer: { status: number; body?: unknown }) {
  return answer.body === undefined
    ? new HttpResponse(null, { status: answer.status })
    : HttpResponse.json(answer.body, { status: answer.status });
}

/**
 * Starts an MSW server for the calling test file. It serves the in-memory
 * Supabase and R2 stores to the real clients. Its last handler answers every
 * other request with a network error and records it, and the test fails when
 * a request reached it, when a fake API recorded an `unexpectedRequest`, or
 * when a handler threw. MSW's own "error" strategy lets requests for some
 * file types (.json, .html and others) through, so it alone cannot keep
 * tests off the real network.
 */
export function useMswServer() {
  const server = setupServer(
    ...postgrestHandlers(db, callRpc, rpcCalls, postgrestRequests),
    ...r2Handlers,
    http.all("*", ({ request }) => unexpectedRequest(request)),
  );
  server.events.on("unhandledException", ({ request, error }) => {
    unexpected.push(
      `${request.method} ${request.url}: the handler threw ${String(error)}`,
    );
  });
  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });
  afterEach(() => {
    server.resetHandlers();
    postgrestRequests.length = 0;
    forgetAccountContextCache();
    forgetLastFetchedThrottle();
    forgetEnrichedTitles();
    forgetResolvedIds();
    resetPosterMemory();
    resetTranslationMemory();
    expect(unexpected.splice(0), "unexpected requests").toEqual([]);
  });
  afterAll(() => {
    server.close();
  });
  return server;
}
