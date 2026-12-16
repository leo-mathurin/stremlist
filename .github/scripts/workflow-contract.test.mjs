import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const ci = readFileSync(".github/workflows/ci.yml", "utf8");
const advisories = readFileSync(".github/workflows/advisories.yml", "utf8");
const deploy = readFileSync(".github/workflows/supabase-deploy.yml", "utf8");

function jobsFromWorkflow(yaml) {
  const jobsSection = yaml.split(/^jobs:\s*$/m)[1] ?? "";
  const jobs = new Map();
  let current = null;
  for (const line of jobsSection.split("\n")) {
    const jobMatch = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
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

test("CI version-bump waits on every push-to-main job so deploy never skips a bumped release", () => {
  const jobs = jobsFromWorkflow(ci);
  const bumpLines = jobs.get("version-bump");
  assert.ok(bumpLines, "version-bump job must exist in ci.yml");

  const needsLine = bumpLines.find((line) => /^\s+needs:\s*/.test(line));
  assert.ok(needsLine, "version-bump must declare needs");
  const rawNeeds = needsLine.replace(/^\s+needs:\s*/, "").trim();
  const needs = rawNeeds.startsWith("[")
    ? rawNeeds
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [rawNeeds];

  const mainPushJobs = [...jobs.entries()]
    .filter(([name, lines]) => {
      if (name === "version-bump") return false;
      const jobIf = lines.find((line) => /^    if:\s*/.test(line));
      if (!jobIf) return true;
      return !jobIf.includes("github.event_name == 'pull_request'");
    })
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
  assert.doesNotMatch(ci, /bun audit/);
  assert.match(advisories, /bun audit --prod/);
  assert.match(advisories, /pull_request:/);
  assert.match(advisories, /schedule:/);
});
