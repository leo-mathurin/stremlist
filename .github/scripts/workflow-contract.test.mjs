import { YAML } from "bun";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const deploy = readFileSync(".github/workflows/supabase-deploy.yml", "utf8");
const ci = YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8"));
const advisories = YAML.parse(
  readFileSync(".github/workflows/advisories.yml", "utf8"),
);

const jobIf = (job) => job.if?.trim().replace(/\s+/g, " ");

const PR_OR_DISPATCH_IFS = [
  "github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'",
  "always() && (github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch')",
];

function runsOnMainPush(jobName, condition) {
  if (condition === undefined) return true;
  if (PR_OR_DISPATCH_IFS.includes(condition)) return false;
  assert.fail(
    `unrecognized job-level if condition on "${jobName}": ${condition}. Classify it explicitly in workflow-contract.test.mjs.`,
  );
}

test("CI version-bump waits on every push-to-main job so deploy never skips a bumped release", () => {
  const bump = ci.jobs["version-bump"];
  assert.ok(bump, "version-bump job must exist in ci.yml");
  assert.equal(
    jobIf(bump),
    "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    "version-bump must run only on pushes to main",
  );

  assert.ok(bump.needs, "version-bump must declare needs");
  const mainPushJobs = Object.entries(ci.jobs)
    .filter(
      ([name, job]) =>
        name !== "version-bump" && runsOnMainPush(name, jobIf(job)),
    )
    .map(([name]) => name);

  assert.deepEqual(
    [bump.needs].flat().sort((a, b) => a.localeCompare(b)),
    mainPushJobs.sort((a, b) => a.localeCompare(b)),
    "version-bump must need every push-to-main job in CI",
  );
  assert.match(deploy, /workflows:\s*\[CI\]/);
  assert.match(deploy, /workflow_run\.conclusion\s*==\s*'success'/);
});

test("production dependency audit runs in advisories.yml instead of blocking CI deploys", () => {
  assert.ok(advisories.name, "advisories.yml must declare a workflow name");
  assert.notEqual(
    advisories.name,
    "CI",
    "advisories.yml must not share the CI workflow name that triggers production deploy",
  );

  assert.doesNotMatch(JSON.stringify(ci), /bun audit\b/);
  const steps = Object.values(advisories.jobs).flatMap((job) => job.steps);
  assert.ok(steps.some((step) => step.run?.trim() === "bun audit --prod"));
  assert.equal(advisories.on.pull_request, null);
  assert.equal(advisories.on.workflow_dispatch, null);
  assert.ok(advisories.on.schedule.length > 0);
  assert.ok(advisories.on.push.branches.includes("main"));
});
