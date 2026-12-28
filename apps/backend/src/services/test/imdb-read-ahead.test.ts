import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { withReadPriority } from "../../providers/read-priority";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { getImdbList, getImdbRatings, getImdbWatchlist } from "../imdb-scraper";

const requestSchema = z.object({
  variables: z.object({
    first: z.number(),
    after: z.string().nullish(),
    position: z.number().optional(),
  }),
});
type PageRequest = z.infer<typeof requestSchema>["variables"];

const server = useMswServer();
const requests: PageRequest[] = [];
let active = 0;
let mostActive = 0;
let untitledId: string | null = null;

beforeEach(() => {
  requests.length = 0;
  active = 0;
  mostActive = 0;
  untitledId = null;
});

const titleId = (index: number) => `tt${String(index).padStart(7, "0")}`;
const idsOf = (items: { listItem: { id: string } }[]) =>
  items.map((item) => item.listItem.id);
const idsUpTo = (total: number) =>
  Array.from({ length: total }, (_, index) => titleId(index));

function search(total: number, offset: number, first: number) {
  const end = Math.min(offset + first, total);
  return {
    total,
    pageInfo: { hasNextPage: end < total, endCursor: String(end) },
    edges: Array.from({ length: Math.max(end - offset, 0) }, (_, index) => ({
      node: { createdDate: "2026-01-01T00:00:00Z" },
      listItem: { id: titleId(offset + index) },
    })),
  };
}

type Page = ReturnType<typeof search>;

function serveList(
  total: number,
  answerAhead: (page: Page, request: PageRequest) => Response | Page = (page) =>
    page,
) {
  server.use(
    http.post("https://api.graphql.imdb.com/", async ({ request }) => {
      const { variables } = requestSchema.parse(await request.json());
      requests.push(variables);
      active++;
      mostActive = Math.max(mostActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      const offset =
        variables.position === undefined
          ? Number(variables.after ?? 0)
          : variables.position - 1;
      const page = search(total, offset, variables.first);
      const answer =
        variables.position === undefined ? page : answerAhead(page, variables);
      if (answer instanceof Response) return answer;
      const list = {
        id: "ls123456789",
        visibility: { id: "PUBLIC" },
        listType: { id: "TITLES" },
        titleListItemSearch: answer,
      };
      return HttpResponse.json({
        data: {
          list,
          predefinedList: list,
          advancedTitleSearch: {
            ...answer,
            edges: answer.edges.map(({ listItem }) => ({
              node: { title: listItem.id === untitledId ? null : listItem },
            })),
          },
        },
      });
    }),
  );
}

const ahead = () => requests.filter(({ position }) => position !== undefined);
const byCursor = () => requests.filter(({ after }) => after);

describe("IMDb pages read ahead", () => {
  it.each([
    ["list", () => getImdbList("ls123456789")],
    ["watchlist", () => getImdbWatchlist("ur12345678")],
    ["ratings", () => getImdbRatings("ur12345678")],
  ])("reads the pages of a %s together, in order", async (_kind, read) => {
    serveList(5_200);

    const { items, complete } = await read();

    expect(idsOf(items)).toEqual(idsUpTo(5_200));
    expect(complete).toBe(true);
    expect(byCursor()).toEqual([]);
    expect(mostActive).toBe(5);
  });

  it("splits what is left of a smaller list into smaller pages", async () => {
    serveList(1_300);

    const { items } = await getImdbList("ls123456789");

    expect(idsOf(items)).toEqual(idsUpTo(1_300));
    expect(ahead().map(({ first, position }) => [position, first])).toEqual([
      [751, 250],
      [1_001, 250],
      [1_251, 50],
    ]);
  });

  it("sends one request for a list of one page", async () => {
    serveList(750);

    await getImdbList("ls123456789");

    expect(requests).toHaveLength(1);
  });

  it("reads one page at a time in the background and for a first page", async () => {
    serveList(2_000);

    const { items } = await withReadPriority("background", () =>
      getImdbList("ls123456789"),
    );
    await getImdbList("ls123456789", { reverse: false });

    expect(idsOf(items)).toEqual(idsUpTo(2_000));
    expect(ahead()).toEqual([]);
    expect(mostActive).toBe(1);
  });

  it("goes on with the cursor after the last position IMDb accepts", async () => {
    serveList(11_000);

    const { items } = await getImdbList("ls123456789");

    expect(idsOf(items)).toEqual(idsUpTo(11_000));
    for (const { first, position = 0 } of ahead()) {
      expect(position + first - 1).toBeLessThanOrEqual(10_000);
    }
    expect(byCursor().map(({ after }) => after)).toEqual(["10000", "10750"]);
  });

  it.each<[string, (page: Page) => Response | Page]>([
    ["ignores the position", (page) => search(9_000, 0, page.edges.length)],
    [
      "answers a short page",
      (page) => ({ ...page, edges: page.edges.slice(1) }),
    ],
    [
      "says that the list changed",
      (page) => ({ ...page, total: page.total + 1 }),
    ],
    [
      "refuses the position",
      () =>
        HttpResponse.json({
          data: { list: null },
          errors: [{ message: "Unknown argument" }],
        }),
    ],
  ])("reads with the cursor when IMDb %s", async (_case, answer) => {
    serveList(9_000, answer);

    const { items, complete } = await getImdbList("ls123456789");

    expect(idsOf(items)).toEqual(idsUpTo(9_000));
    expect(complete).toBe(true);
    expect(byCursor()).toHaveLength(11);
    expect(mostActive).toBeLessThanOrEqual(5);
  });

  it.each([10, 1_200])(
    "reads each rating once when IMDb has no title for rating %i",
    async (index) => {
      untitledId = titleId(index);
      serveList(3_000);

      const { items } = await getImdbRatings("ur12345678");

      expect(idsOf(items)).toEqual(
        idsUpTo(3_000).filter((id) => id !== untitledId),
      );
    },
  );

  it("fails like before and sends nothing new after a failed page", async () => {
    serveList(9_000, (page, { position }) =>
      position === 751 ? new HttpResponse(null, { status: 429 }) : page,
    );

    await expect(getImdbList("ls123456789")).rejects.toMatchObject({
      status: 429,
    });

    expect(byCursor()).toEqual([]);
    await vi.waitFor(() => expect(active).toBe(0));
    expect(requests.length).toBeLessThan(12);
  });
});
