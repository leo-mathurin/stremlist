import assert from "node:assert/strict";
import { test } from "node:test";
import { productionState } from "./production-state.mjs";

const ci = (conclusion) => ({
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  updated_at: "2026-12-24T15:39:52Z",
  html_url: "https://ci",
});
const deploy = (conclusion, created_at = "2026-12-24T15:39:54Z") => ({
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  created_at,
  html_url: "https://deploy",
});
const statusOf = (input) => productionState(input).status;

test("waits for CI and for the deploy", () => {
  assert.equal(statusOf({ ci: undefined, deploys: [] }), "waiting");
  assert.equal(statusOf({ ci: ci(null), deploys: [] }), "waiting");
  assert.equal(statusOf({ ci: ci("success"), deploys: [] }), "waiting");
  assert.equal(
    statusOf({ ci: ci("success"), deploys: [deploy(null)] }),
    "waiting",
  );
});

test("stops at once when CI failed and no deploy can follow", () => {
  assert.equal(statusOf({ ci: ci("failure"), deploys: [] }), "failed");
  assert.equal(
    statusOf({ ci: ci("failure"), deploys: [deploy("skipped")] }),
    "failed",
  );
});

test("stops at once when the deploy failed", () => {
  assert.equal(
    statusOf({ ci: ci("success"), deploys: [deploy("failure")] }),
    "failed",
  );
});

test("accepts the deploy of a newer merge that contains this one", () => {
  const newer = deploy("success", "2026-12-24T15:50:00Z");
  assert.equal(
    productionState({ ci: ci("success"), deploys: [newer, deploy("failure")] })
      .run,
    newer,
  );
  assert.equal(
    statusOf({ ci: ci("failure"), deploys: [newer, deploy("skipped")] }),
    "deployed",
  );
});

test("accepts the deploy when CI runs again after the release", () => {
  const before = deploy("success", "2026-12-24T15:39:00Z");
  for (const conclusion of ["success", "failure", null]) {
    assert.equal(
      statusOf({ ci: ci(conclusion), deploys: [before] }),
      "deployed",
    );
  }
});

test("ignores a deploy of an older merge", () => {
  const older = deploy("failure", "2026-12-24T15:39:00Z");
  assert.equal(statusOf({ ci: ci("success"), deploys: [older] }), "waiting");
});
