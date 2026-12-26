import { spawnSync } from "node:child_process";

const [workdir, container] = process.argv.slice(2);
if (!workdir || !container) {
  throw new Error("Usage: dev-local-cleanup.mjs <workdir> <container>");
}

process.on("SIGTERM", () => {
  console.error("Ignored SIGTERM: the cleanup ends after dev:local does.");
});

process.stdin.resume();
await new Promise((resolve) => {
  process.stdin.once("end", resolve);
  process.stdin.once("error", resolve);
});

for (const [command, ...args] of [
  ["supabase", "stop", "--workdir", workdir],
  ["docker", "stop", container],
]) {
  const { error, status } = spawnSync(command, args, {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (error || status !== 0) {
    console.error(`${command} stop failed: ${error?.message ?? status}`);
    process.exitCode = 1;
  }
}
