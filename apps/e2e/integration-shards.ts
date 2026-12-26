import { readdirSync } from "node:fs";
import { join } from "node:path";

const FILE_SECONDS = new Map([
  ["addon-api", 10],
  ["catalog-features", 52],
  ["catalog-preview", 7],
  ["configuration-transitions", 38],
  ["configure-page", 54],
  ["home-onboarding", 13],
  ["legacy-installs", 8],
  ["merged-lists", 16],
  ["new-titles", 18],
  ["phone-journey", 4],
  ["plex", 17],
  ["poster-source", 7],
  ["provider-actions", 11],
  ["provider-connections", 16],
  ["provider-contract", 2],
  ["provider-links", 4],
  ["provider-stremio", 68],
  ["provider-sync-status", 2],
  ["stremio-catalogs", 46],
  ["stremio-install", 29],
  ["stremio-meta", 6],
  ["sync-status", 17],
  ["touch-reorder", 7],
  ["watch-tracking", 28],
]);
const NEW_FILE_SECONDS = 20;
const SUFFIX = ".e2e.ts";

const [index = 0, total = 0] = (process.argv[2] ?? "").split("/").map(Number);
if (!Number.isInteger(index) || index < 1 || !(index <= total)) {
  throw new Error("Usage: bun integration-shards.ts <index>/<total>");
}

const files = readdirSync(join(import.meta.dirname, "test"), {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith(SUFFIX))
  .map((file) => ({
    file,
    seconds:
      FILE_SECONDS.get(file.slice(0, -SUFFIX.length)) ?? NEW_FILE_SECONDS,
  }))
  .sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1));

const shards = Array.from({ length: total }, () => ({
  seconds: 0,
  files: [] as string[],
}));
for (const { file, seconds } of files) {
  const lightest = shards.reduce((least, shard) =>
    shard.seconds < least.seconds ? shard : least,
  );
  lightest.seconds += seconds;
  lightest.files.push(`test/${file}`);
}
console.log(shards[index - 1]?.files.sort().join(" "));
