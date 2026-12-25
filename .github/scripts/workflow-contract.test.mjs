import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const ci = readFileSync(".github/workflows/ci.yml", "utf8");
const advisories = readFileSync(".github/workflows/advisories.yml", "utf8");
const deploy = readFileSync(".github/workflows/supabase-deploy.yml", "utf8");

function stripComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unquote(value) {
  const trimmed = stripComment(value);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function uncommentedLines(yaml) {
  return yaml
    .split("\n")
    .map((line) => stripComment(line))
    .filter(Boolean);
}

function jobsFromWorkflow(yaml) {
  const lines = yaml.split("\n");
  const jobsStart = lines.findIndex((line) => /^jobs:\s*(#.*)?$/.test(line));
  assert.ok(jobsStart >= 0, "workflow must declare a top-level jobs section");
  const jobs = new Map();
  let current = null;
  for (let i = jobsStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[a-zA-Z0-9_-]+:/.test(line)) break;
    const jobMatch = /^  ([a-zA-Z0-9_-]+):\s*(#.*)?$/.exec(line);
    if (jobMatch) {
      current = jobMatch[1];
      jobs.set(current, []);
      continue;
    }
    if (current) {
      jobs.get(current).push(line);
    }
  }
  return jobs;
}

function parseJobIf(jobLines) {
  const idx = jobLines.findIndex((line) => /^    if:\s*/.test(line));
  if (idx === -1) return null;
  const raw = stripComment(jobLines[idx].replace(/^    if:\s*/, ""));
  if (!/^[>|][-+]?$/.test(raw)) {
    return unquote(raw);
  }
  const block = [];
  for (let i = idx + 1; i < jobLines.length; i += 1) {
    const line = jobLines[i];
    if (line.trim() === "") continue;
    if (!line.startsWith("      ")) break;
    block.push(line.trim());
  }
  return block.join(" ");
}

function parseJobNeeds(jobLines) {
  const idx = jobLines.findIndex((line) => /^    needs:\s*/.test(line));
  assert.ok(idx >= 0, "job must declare needs at job indentation");
  const raw = stripComment(jobLines[idx].replace(/^    needs:\s*/, ""));
  if (raw === "") {
    const items = [];
    for (let i = idx + 1; i < jobLines.length; i += 1) {
      const line = jobLines[i];
      if (line.trim() === "" || /^\s*#/.test(line)) continue;
      const itemMatch = /^      -\s+(.+)$/.exec(line);
      if (!itemMatch) break;
      items.push(unquote(itemMatch[1]));
    }
    return items;
  }
  if (raw.startsWith("[")) {
    assert.ok(raw.endsWith("]"), `unterminated flow needs list: ${raw}`);
    return raw
      .slice(1, -1)
      .split(",")
      .map((item) => unquote(item))
      .filter(Boolean);
  }
  return [unquote(raw)];
}

const NON_MAIN_PUSH_IFS = new Set([
  "github.event_name == 'pull_request'",
  "github.event_name == 'workflow_dispatch'",
  "github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'",
  "github.event_name == 'workflow_dispatch' || github.event_name == 'pull_request'",
  "always() && (github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch')",
]);

const MAIN_PUSH_IFS = new Set([
  "github.event_name == 'push' && github.ref == 'refs/heads/main'",
  "github.ref == 'refs/heads/main' && github.event_name == 'push'",
]);

function runsOnMainPush(jobName, jobIf) {
  if (jobIf === null) return true;
  if (NON_MAIN_PUSH_IFS.has(jobIf)) return false;
  if (MAIN_PUSH_IFS.has(jobIf)) return true;
  assert.fail(
    `unrecognized job-level if condition on "${jobName}": ${jobIf}. Classify it explicitly in workflow-contract.test.mjs.`,
  );
}

test("CI version-bump waits on every push-to-main job so deploy never skips a bumped release", () => {
  const jobs = jobsFromWorkflow(ci);
  const bumpLines = jobs.get("version-bump");
  assert.ok(bumpLines, "version-bump job must exist in ci.yml");
  assert.equal(
    parseJobIf(bumpLines),
    "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    "version-bump must run only on pushes to main",
  );

  const needs = parseJobNeeds(bumpLines);
  const mainPushJobs = [...jobs.entries()]
    .filter(
      ([name, lines]) =>
        name !== "version-bump" && runsOnMainPush(name, parseJobIf(lines)),
    )
    .map(([name]) => name);

  assert.deepEqual(
    [...needs].sort((a, b) => a.localeCompare(b)),
    [...mainPushJobs].sort((a, b) => a.localeCompare(b)),
    "version-bump must need every push-to-main job in CI",
  );
  assert.match(deploy, /workflows:\s*\[CI\]/);
  assert.match(deploy, /workflow_run\.conclusion\s*==\s*'success'/);
});

test("production dependency audit runs in advisories.yml instead of blocking CI deploys", () => {
  const ciActive = uncommentedLines(ci).join("\n");
  const advisoriesActive = uncommentedLines(advisories).join("\n");

  const nameMatch = /^name:\s*(.+)$/m.exec(advisoriesActive);
  assert.ok(nameMatch, "advisories.yml must declare a workflow name");
  assert.notEqual(
    unquote(nameMatch[1]),
    "CI",
    "advisories.yml must not share the CI workflow name that triggers production deploy",
  );

  assert.doesNotMatch(ciActive, /\bbun audit\b/);
  assert.match(advisoriesActive, /^\s*run:\s*bun audit --prod$/m);
  assert.match(advisoriesActive, /^pull_request:$/m);
  assert.match(advisoriesActive, /^workflow_dispatch:$/m);
  assert.match(advisoriesActive, /^schedule:$/m);
  assert.match(advisoriesActive, /^branches:\s*\[.*\bmain\b.*\]$/m);
});
