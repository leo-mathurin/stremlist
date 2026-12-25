/**
 * Decides what a merge into main waits for. `ci` is its CI run. `deploys` are
 * the `Supabase deploy` runs whose commit contains the merge. A successful one
 * always released the merge: release-sha.mjs stops a deploy that main overtook.
 * Any other run from before the end of CI tests an older merge, so it is ignored.
 */
export function productionState({ ci, deploys }) {
  if (!ci) return { status: "waiting", reason: "CI has not started" };
  const deployed = deploys.find((run) => run.conclusion === "success");
  if (deployed) return { status: "deployed", run: deployed };
  if (ci.status !== "completed") {
    return { status: "waiting", reason: `CI is ${ci.status}: ${ci.html_url}` };
  }
  const relevant = deploys.filter(
    (run) => Date.parse(run.created_at) >= Date.parse(ci.updated_at) - 5_000,
  );
  const active = relevant.find((run) => run.status !== "completed");
  if (active) {
    return {
      status: "waiting",
      reason: `Supabase deploy is ${active.status}: ${active.html_url}`,
    };
  }
  if (ci.conclusion !== "success") {
    return {
      status: "failed",
      reason: `CI ended with ${ci.conclusion}, so nothing deploys: ${ci.html_url}`,
    };
  }
  if (relevant.length === 0) {
    return { status: "waiting", reason: "Supabase deploy has not started" };
  }
  return {
    status: "failed",
    reason: `Supabase deploy ended with ${relevant[0].conclusion}: ${relevant[0].html_url}`,
  };
}
