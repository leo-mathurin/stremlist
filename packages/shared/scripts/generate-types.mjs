import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const action = new URL(
  "../../../.github/actions/setup/action.yml",
  import.meta.url,
);
const output = new URL("../src/database.types.ts", import.meta.url);
const pinned = /uses: supabase\/setup-cli@[\s\S]*?version: ([\d.]+)/.exec(
  readFileSync(action, "utf8"),
)?.[1];
if (!pinned) throw new Error(`No Supabase CLI version in ${action.pathname}`);

function run(command, args) {
  return spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const installed = run("supabase", ["--version"]).stdout?.trim();
const cli =
  installed === pinned ? ["supabase"] : ["bunx", `supabase@${pinned}`];
if (installed !== pinned) {
  console.error(
    `Supabase CLI ${installed ?? "not found"}, CI uses ${pinned}: running ${cli.join(" ")}`,
  );
}
const [command, ...prefix] = cli;
const result = run(command, [
  ...prefix,
  "gen",
  "types",
  "typescript",
  "--local",
  "--schema",
  "public",
]);
if (result.status !== 0 || !result.stdout.includes("export type Database")) {
  console.error("No types were generated. Is local Supabase running?");
  process.exit(1);
}
writeFileSync(output, result.stdout);
