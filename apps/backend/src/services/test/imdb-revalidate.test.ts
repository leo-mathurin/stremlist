import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { HttpError } from "../../providers/http";
import { imdbProvider } from "../../providers/imdb";
import { IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  IMDB_VISIBILITY_WAIT_MS,
  resetImdbStaleRefreshState,
  revalidatePublicImdbSource,
} from "../imdb-stale-refresh";

const server = useMswServer();

const graphqlOpSchema = z.object({
  operationName: z.string(),
});

afterEach(() => {
  resetImdbStaleRefreshState();
});

describe("revalidatePublicImdbSource", () => {
  const sources = [
    ["list", "ls7770001", "list", "ValidateList"],
    ["watchlist", "ur7770001", "predefinedList", "ValidateWatchlist"],
  ] as const;

  for (const [kind, ref, field, validateOp] of sources) {
    it(`returns public, private, FORBIDDEN, and confirmed not_found for ${kind} with a single lightweight Validate query`, async () => {
      const ops: string[] = [];
      const queue: Response[] = [
        HttpResponse.json({
          data: { [field]: { id: ref, visibility: { id: "PUBLIC" } } },
        }),
        HttpResponse.json({
          data: { [field]: { id: ref, visibility: { id: "PRIVATE" } } },
        }),
        HttpResponse.json({
          data: { [field]: null },
          errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
        }),
        HttpResponse.json({
          data: { [field]: { id: ref, visibility: { id: "PRIVATE" } } },
          errors: [
            {
              message: "Failed to fetch field",
              extensions: { code: "INTERNAL_SERVER_ERROR" },
            },
          ],
        }),
        HttpResponse.json({ data: { [field]: null } }),
      ];

      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          ops.push(graphqlOpSchema.parse(await request.json()).operationName);
          const next = queue.shift();
          if (!next) throw new Error("Unexpected extra IMDb call");
          return next;
        }),
      );

      await expect(
        revalidatePublicImdbSource(imdbProvider, ref),
      ).resolves.toEqual({ status: "public" });
      await expect(
        revalidatePublicImdbSource(imdbProvider, ref),
      ).resolves.toEqual({ status: "revoked", reason: "private" });
      await expect(
        revalidatePublicImdbSource(imdbProvider, ref),
      ).resolves.toEqual({ status: "revoked", reason: "private" });
      await expect(
        revalidatePublicImdbSource(imdbProvider, ref),
      ).resolves.toEqual({ status: "revoked", reason: "private" });
      await expect(
        revalidatePublicImdbSource(imdbProvider, ref),
      ).resolves.toEqual({ status: "revoked", reason: "not_found" });

      expect(ops).toEqual(Array(5).fill(validateOp));
    });

    it(`only treats RESOURCE_NOT_FOUND on the ${kind} itself as a removal`, async () => {
      const missing = (key: string) => ({
        path: [field, key],
        extensions: { code: "RESOURCE_NOT_FOUND" },
      });
      const errors = [missing("visibility"), missing("id")];
      if (kind === "list") errors.push(missing("listType"));
      server.use(
        http.post(IMDB_GRAPHQL, () =>
          HttpResponse.json({
            data: { [field]: null },
            errors,
          }),
        ),
      );
      expect(await revalidatePublicImdbSource(imdbProvider, ref)).toEqual({
        status: "revoked",
        reason: "not_found",
      });
      errors.push({
        path: [field, "id"],
        extensions: { code: "INTERNAL_SERVER_ERROR" },
      });
      expect((await revalidatePublicImdbSource(imdbProvider, ref)).status).toBe(
        "unavailable",
      );
      errors.splice(0, errors.length, missing("titleListItemSearch"));
      expect((await revalidatePublicImdbSource(imdbProvider, ref)).status).toBe(
        "unavailable",
      );
      errors.splice(0, errors.length, missing("visibility"));
      expect((await revalidatePublicImdbSource(imdbProvider, ref)).status).toBe(
        "unavailable",
      );
    });

    it(`reads a deleted ${kind} as not found, not as an outage`, async () => {
      const keys = ["listType", "visibility", "name", "id"];
      server.use(
        http.post(IMDB_GRAPHQL, () =>
          HttpResponse.json({
            data: { [field]: null },
            errors: keys.map((key) => ({
              path: [field, key],
              extensions: { code: "RESOURCE_NOT_FOUND" },
            })),
          }),
        ),
      );
      for (const firstPage of [
        undefined,
        { reverse: false },
        { reverse: true },
      ])
        await expect(
          imdbProvider.fetchSource(ref, { connection: null, firstPage }),
        ).rejects.toMatchObject({ reason: "not_found" });
    });

    it(
      "distinguishes an invalid public source ID from a malformed query for " +
        kind,
      async () => {
        const fieldName = kind === "watchlist" ? "requestingUserId" : "listId";
        let message = "Value '750' at 'first' failed to satisfy constraint";
        server.use(
          http.post(IMDB_GRAPHQL, () =>
            HttpResponse.json({
              data: { [field]: null },
              errors: [{ message, extensions: { code: "BAD_USER_INPUT" } }],
            }),
          ),
        );
        expect(
          (await revalidatePublicImdbSource(imdbProvider, ref)).status,
        ).toBe("unavailable");
        message =
          "Invalid input: Value '" +
          ref +
          "' at '" +
          fieldName +
          "' failed to satisfy constraint";
        expect(await revalidatePublicImdbSource(imdbProvider, ref)).toEqual({
          status: "revoked",
          reason: "not_found",
        });
      },
    );

    it.each([
      [
        "HTTP 429",
        () => new HttpResponse("Too Many Requests", { status: 429 }),
      ],
      ["HTTP 503", () => new HttpResponse("Unavailable", { status: 503 })],
      ["HTTP 403", () => new HttpResponse("Forbidden", { status: 403 })],
      ["transport error", () => HttpResponse.error()],
      [
        "GraphQL INTERNAL_SERVER_ERROR",
        () =>
          HttpResponse.json({
            data: { [field]: null },
            errors: [
              {
                message: "transient",
                extensions: { code: "INTERNAL_SERVER_ERROR" },
              },
            ],
          }),
      ],
      ["incomplete payload (data: {})", () => HttpResponse.json({ data: {} })],
      [
        "ambiguous visibility",
        () =>
          HttpResponse.json({
            data: { [field]: { id: ref, visibility: { id: "UNLISTED" } } },
          }),
      ],
    ])(
      `returns unavailable without a 400-title fallback probe on %s for ${kind}`,
      async (_label, respond) => {
        const ops: string[] = [];
        server.use(
          http.post(IMDB_GRAPHQL, async ({ request }) => {
            ops.push(graphqlOpSchema.parse(await request.json()).operationName);
            return respond();
          }),
        );

        const result = await revalidatePublicImdbSource(imdbProvider, ref);

        expect(result.status).toBe("unavailable");
        expect(ops).toEqual([validateOp]);
      },
    );
  }

  it("starts a new check when the running one gets no answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const started = Promise.withResolvers<void>();
    server.use(
      http.post(
        IMDB_GRAPHQL,
        () => {
          started.resolve();
          return new Promise<never>(() => {});
        },
        { once: true },
      ),
      http.post(IMDB_GRAPHQL, () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls7779998",
              visibility: { id: "PUBLIC" },
              listType: { id: "TITLES" },
            },
          },
        }),
      ),
    );
    try {
      const dead = revalidatePublicImdbSource(imdbProvider, "ls7779998");
      let deadSettled = false;
      void dead.finally(() => (deadSettled = true));
      await started.promise;
      vi.setSystemTime(Date.now() + IMDB_VISIBILITY_WAIT_MS);

      const next = await revalidatePublicImdbSource(imdbProvider, "ls7779998");
      expect(next).toEqual({ status: "public" });
      expect(deadSettled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces concurrent revalidations per sourceRef on both success and technical failure", async () => {
    const ops: string[] = [];
    const gate = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        ops.push(graphqlOpSchema.parse(await request.json()).operationName);
        await gate.promise;
        return new HttpResponse("Too Many Requests", { status: 429 });
      }),
    );

    const first = revalidatePublicImdbSource(imdbProvider, "ls7779999");
    const second = revalidatePublicImdbSource(imdbProvider, "ls7779999");
    expect(first).toBe(second);

    gate.resolve();
    const [a, b] = await Promise.all([first, second]);

    expect(a.status).toBe("unavailable");
    expect(b).toBe(a);
    if (a.status === "unavailable") {
      expect(a.error).toBeInstanceOf(HttpError);
    }
    expect(ops).toEqual(["ValidateList"]);
  });
});
