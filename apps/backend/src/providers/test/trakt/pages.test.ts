import { delay, http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { TRAKT_API, traktGetAll } from "../../trakt/api";
import { resetTraktTest, restoreTraktTest } from "./harness";

const server = useMswServer();
const PATH = "/lists/42/items";
const numbers = (length: number) => Array.from({ length }, (_, n) => n);

let asked: number[] = [];
let reading = 0;
let mostAtOnce = 0;

function serve(total: number, failingPage?: number) {
  server.use(
    http.get(`${TRAKT_API}${PATH}`, async ({ request }) => {
      const query = new URL(request.url).searchParams;
      const page = Number(query.get("page"));
      const limit = Number(query.get("limit"));
      asked.push(page);
      reading += 1;
      mostAtOnce = Math.max(mostAtOnce, reading);
      await delay(page % 2 === 0 ? 20 : 5);
      reading -= 1;
      if (page === failingPage) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json(
        numbers(total).slice((page - 1) * limit, page * limit),
        {
          headers: {
            "X-Pagination-Page-Count": String(Math.ceil(total / limit)),
          },
        },
      );
    }),
  );
}

const readAll = (maxItems: number, placeholderCounts = false) =>
  traktGetAll(PATH, z.number(), null, { maxItems, placeholderCounts });

beforeEach(() => {
  resetTraktTest(server);
  asked = [];
  reading = 0;
  mostAtOnce = 0;
});
afterEach(restoreTraktTest);

describe("Trakt pages", () => {
  it("reads at most four pages at once and keeps the order", async () => {
    serve(1_600);
    expect(await readAll(10_000)).toEqual({
      items: numbers(1_600),
      complete: true,
      visitorCapped: false,
    });
    expect(asked.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(mostAtOnce).toBe(4);
  });

  it("asks for no page beyond the item limit", async () => {
    serve(5_000);
    expect(await readAll(600)).toEqual({
      items: numbers(600),
      complete: false,
      visitorCapped: false,
    });
    expect(asked.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("asks for no more pages after one fails", async () => {
    serve(5_000, 3);
    await expect(readAll(10_000)).rejects.toThrow();
    expect(Math.max(...asked)).toBe(5);
  });

  it("reads the body of a page while another page still waits", async () => {
    const bodyRead = Promise.withResolvers<string>();
    const headers = { "X-Pagination-Page-Count": "3" };
    server.use(
      http.get(`${TRAKT_API}${PATH}`, async ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page"));
        if (page === 3) {
          const state = await Promise.race([
            bodyRead.promise,
            delay(1_000).then(() => "not read"),
          ]);
          if (state !== "read") return new HttpResponse(null, { status: 500 });
        }
        if (page !== 2) return HttpResponse.json([page], { headers });
        const chunks = ["[", " ", " ", " ", " ", "2]"];
        return new HttpResponse(
          new ReadableStream({
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk) {
                controller.enqueue(new TextEncoder().encode(chunk));
                return;
              }
              controller.close();
              bodyRead.resolve("read");
            },
          }),
          { headers },
        );
      }),
    );
    expect((await readAll(10_000)).items).toEqual([1, 2, 3]);
  });

  it("reads one page at a time when the page count is a placeholder", async () => {
    serve(600);
    expect((await readAll(10_000, true)).items).toEqual(numbers(600));
    expect(asked).toEqual([1, 2, 3, 4]);
    expect(mostAtOnce).toBe(1);
  });
});
