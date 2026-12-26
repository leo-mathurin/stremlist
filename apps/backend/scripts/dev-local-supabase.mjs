import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cleanupScript = fileURLToPath(
  new URL("./dev-local-cleanup.mjs", import.meta.url),
);

export const excludedServices =
  "gotrue,realtime,storage-api,imgproxy,studio,edge-runtime,logflare,vector,supavisor,mailpit,postgres-meta";

const excludedContainers = [
  "auth",
  "realtime",
  "storage",
  "imgproxy",
  "studio",
  "edge_runtime",
  "analytics",
  "vector",
  "pooler",
  "inbucket",
  "pg_meta",
];

/** @param {string} config */
export function migrateSmtpConfig(config) {
  return config.replace(/^\[inbucket\]([ \t]*(?:#.*)?\r?)$/m, "[local_smtp]$1");
}

/**
 * @param {string[]} args
 * @param {{ cwd: string, projectId: string, capture?: boolean }} options
 */
export function runSupabase(args, { cwd, projectId, capture = true }) {
  const result = spawnSync("supabase", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(`supabase ${args[0]} failed`);
  }

  const expectedStopped = new Set(
    excludedContainers.map((name) => `supabase_${name}_${projectId}`),
  );
  const stderr = result.stderr
    .split(/\r?\n/)
    .filter((line) => {
      const stopped = /^Stopped services: \[(.+)\]$/.exec(line);
      if (stopped) {
        return !stopped[1]
          .split(/\s+/)
          .every((name) => expectedStopped.has(name));
      }
      return (
        line.trim() !== "" &&
        line !== "supabase start is already running." &&
        line !== "supabase local development setup is running." &&
        !line.startsWith("A new version of Supabase CLI is available: ") &&
        !/^We recommend updating regularly for new features and bug fixes: https:\/\/supabase\.com\/docs\/guides\/cli\/getting-started#updating-the-supabase-cli$/.test(
          line,
        )
      );
    })
    .join("\n");
  if (stderr) process.stderr.write(`${stderr}\n`);
  if (!capture && result.stdout) process.stdout.write(result.stdout);
  return result.stdout;
}

function cleanupIsRunning(workdir) {
  const { error, status, stdout } = spawnSync("ps", ["-axww", "-o", "args="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (error) throw error;
  if (status !== 0) throw new Error("ps failed");
  return stdout
    .split("\n")
    .some((line) => line.includes(`${cleanupScript} ${workdir} `));
}

/**
 * Stop the stack when this process ends, for any reason. The cleanup runs in
 * its own process group and waits for its stdin to close, so Ctrl-C, a closed
 * terminal and SIGKILL all reach it. Data volumes are kept.
 *
 * @param {{ workdir: string, container: string, waitMs?: number }} options
 */
export async function stopStackOnExit({ workdir, container, waitMs = 60_000 }) {
  const deadline = Date.now() + waitMs;
  if (cleanupIsRunning(workdir)) {
    console.log("Waiting for the previous dev:local to stop its services…");
    do {
      if (Date.now() >= deadline) {
        throw new Error(
          "Another dev:local still uses this worktree's services. Stop it first.",
        );
      }
      await setTimeout(500);
    } while (cleanupIsRunning(workdir));
  }
  const log = openSync(`${workdir}/cleanup.log`, "w");
  const cleanup = spawn(process.execPath, [cleanupScript, workdir, container], {
    detached: true,
    stdio: ["pipe", log, log],
  });
  closeSync(log);
  await new Promise((resolve, reject) => {
    cleanup.once("spawn", resolve);
    cleanup.once("error", reject);
  });
  cleanup.unref();
  cleanup.stdin.unref?.();
  return cleanup;
}
