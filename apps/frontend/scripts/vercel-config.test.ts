import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../vercel.json";

test("the one-year cache applies after a file hit, never to a missing hashed file", () => {
  assert.deepEqual(config.routes, [
    { handle: "hit" },
    {
      src: "/assets/(.*)",
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
      continue: true,
    },
  ]);
  assert.equal("headers" in config, false);
});
