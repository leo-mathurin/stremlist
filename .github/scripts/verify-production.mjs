import { execFileSync } from "node:child_process";
import { productionState } from "./production-state.mjs";

const REPO = "repos/leo-mathurin/stremlist";
const MANIFEST_URL = "https://api.stremlist.com/manifest.json";
const RUNS =
  "[.workflow_runs[] | {status, conclusion, created_at, updated_at, head_sha, html_url}]";
const POLL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 3;
const START_TIMEOUT_MS = 2 * 60_000;
const TIMEOUT_MS = 15 * 60_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry(read) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) throw error;
      console.log(`Trying again: ${error.message}`);
      await sleep(POLL_MS);
    }
  }
}

function api(path, jq) {
  const output = execFileSync("gh", ["api", `${REPO}/${path}`, "--jq", jq], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: REQUEST_TIMEOUT_MS,
  });
  return JSON.parse(output);
}

function mergeSha(input) {
  if (/^\d{1,6}$/.test(input)) {
    const pull = api(`pulls/${input}`, "{merged, merge_commit_sha}");
    if (!pull.merged) throw new Error(`PR #${input} is not merged`);
    return pull.merge_commit_sha;
  }
  return api(`commits/${input}`, "{sha}").sha;
}

const contains = new Map();
function containsMerge(sha, head) {
  if (!contains.has(head)) {
    const { status } = api(`compare/${sha}...${head}`, "{status}");
    contains.set(head, status === "ahead" || status === "identical");
  }
  return contains.get(head);
}

function readState(sha) {
  const [ci] = api(
    `actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`,
    RUNS,
  );
  if (!ci) return productionState({ ci, deploys: [] });
  const deploys = api(
    "actions/workflows/supabase-deploy.yml/runs?per_page=20",
    RUNS,
  ).filter((run) => Date.parse(run.created_at) >= Date.parse(ci.created_at));
  const newest = deploys.find((run) => run.conclusion === "success");
  const covering =
    newest && containsMerge(sha, newest.head_sha)
      ? [newest]
      : deploys.filter((run) => containsMerge(sha, run.head_sha));
  const state = productionState({ ci, deploys: covering });
  if (state.status !== "failed") return state;
  const [latest] = api(
    "actions/workflows/ci.yml/runs?event=push&branch=main&per_page=1",
    RUNS,
  );
  return latest.head_sha !== sha && containsMerge(sha, latest.head_sha)
    ? productionState({ ci: latest, deploys: covering })
    : state;
}

async function waitForDeploy(sha) {
  const start = Date.now();
  let lastReason;
  let reasonStart = start;
  for (;;) {
    const state = await retry(() => readState(sha));
    if (state.status === "deployed") return state.run;
    if (state.status === "failed") throw new Error(state.reason);
    if (state.reason !== lastReason) {
      console.log(state.reason);
      lastReason = state.reason;
      reasonStart = Date.now();
    }
    const neverStarted =
      state.reason.includes("not started") &&
      Date.now() - reasonStart > START_TIMEOUT_MS;
    if (neverStarted || Date.now() - start > TIMEOUT_MS) {
      throw new Error(`Timed out. ${state.reason}`);
    }
    await sleep(POLL_MS);
  }
}

async function checkVersion(head) {
  const file = await retry(() =>
    api(`contents/package.json?ref=${head}`, "{content}"),
  );
  const { version } = JSON.parse(
    Buffer.from(file.content, "base64").toString("utf8"),
  );
  const live = await retry(async () => {
    const response = await fetch(`${MANIFEST_URL}?verify=${Date.now()}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`${MANIFEST_URL}: HTTP ${response.status}`);
    }
    return response.json();
  });
  if (live.version !== version) {
    throw new Error(
      `Production serves v${live.version}, but the deploy released v${version}`,
    );
  }
  return version;
}

const [input] = process.argv.slice(2);
if (!/^(?:\d{1,6}|[0-9a-f]{7,40})$/.test(input ?? "")) {
  console.error("Usage: bun run verify:production <PR number | merge SHA>");
  process.exit(2);
}
try {
  const sha = mergeSha(input);
  const run = await waitForDeploy(sha);
  const version = await checkVersion(run.head_sha);
  console.log(`Production serves v${version}, which contains ${sha}`);
  console.log(run.html_url);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
