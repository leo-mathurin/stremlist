import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../vercel.json";

const matches = (source: string, path: string) =>
  new RegExp(`^${source}$`).test(path);
const cacheControl = (path: string) =>
  config.headers
    .filter((rule) => matches(rule.source, path))
    .flatMap((rule) => rule.headers)
    .find((header) => header.key === "Cache-Control")?.value;
const rewrite = (path: string) =>
  config.rewrites.find((rule) => matches(rule.source, path))?.destination;

test("only hashed files are cached for a year", () => {
  assert.equal(
    cacheControl("/assets/index-abc123.js"),
    "public, max-age=31536000, immutable",
  );
  for (const path of ["/", "/configure", "/favicon.ico", "/providers/plex.png"])
    assert.equal(cacheControl(path), undefined, path);
});

test("a missing hashed file never falls back to HTML", () => {
  assert.equal(rewrite("/assets/missing-abc123.js"), undefined);
  assert.equal(rewrite("/"), "/index.html");
  assert.equal(rewrite("/configure"), "/configure/index.html");
  for (const path of ["/unknown-page", "/a/b", "/assets"])
    assert.equal(rewrite(path), "/404.html", path);
});
