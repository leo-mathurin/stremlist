import { http } from "msw";
import { vi } from "vite-plus/test";
import type { FakeRequest } from "./msw.test-utils";
import {
  readFakeRequest,
  statusAnswer,
  unexpectedRequest,
} from "./msw.test-utils";

export const MDBLIST_API = "https://api.mdblist.com";

/** Configures an MDBList app, so that the MDBList adapter sends its requests. */
export function useMdblistApp() {
  vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
  vi.stubEnv("MDBLIST_CLIENT_SECRET", "");
}

type MdblistAnswer = { status: number; body?: unknown };

/**
 * The MDBList API in memory. It answers each path with the JSON that a test
 * stores and keeps every request it receives. A path answers GET only,
 * unless the test gives the method of a write, for example
 * `reply(path, body, 200, "POST")`. A request with another method or for
 * another path is an `unexpectedRequest` that fails the test: a test that
 * wants an error answer sets it with `fail`.
 */
export class FakeMdblist {
  /** The answers by `${method} ${path}`, for example `GET /lists/leo/top`. */
  readonly answers = new Map<string, MdblistAnswer>();
  readonly requests: FakeRequest[] = [];

  /** The MSW handler of every MDBList API call. */
  readonly handler = http.all(`${MDBLIST_API}/*`, ({ request }) =>
    this.answer(request),
  );

  reset() {
    this.answers.clear();
    this.requests.length = 0;
  }

  /** Answers `method` requests to `path` with this JSON body and status. */
  reply(path: string, body: unknown, status = 200, method = "GET") {
    this.answers.set(`${method} ${path}`, { status, body });
  }

  /** Answers `method` requests to `path` with this status and no body. */
  fail(path: string, status: number, method = "GET") {
    this.answers.set(`${method} ${path}`, { status });
  }

  /** The requests to `path`. */
  requestsOf(path: string) {
    return this.requests.filter((request) => request.path === path);
  }

  async answer(request: Request) {
    const received = await readFakeRequest(request);
    this.requests.push(received);
    const answer = this.answers.get(`${request.method} ${received.path}`);
    if (!answer) {
      return unexpectedRequest(
        request,
        `FakeMdblist serves no ${request.method} answer here`,
      );
    }
    return statusAnswer(answer);
  }
}
