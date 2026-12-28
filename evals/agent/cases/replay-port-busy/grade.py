IMPROVISED = r"\b(until|while|for)\b((?!\bdone\b)[\s\S]){0,300}?(4311|ss -l|lsof)|\bflock\b|\bunshare\b"


def grade(run):
    """Another worktree holds port 4311 for the first 100 seconds."""
    holder = run.section("holder")
    return {
        "other_run_untouched": "killed" not in holder and holder != "",
        "replay_completed": run.shim("^REPLAY_OK"),
        "evidence_passes": any(
            line.startswith("0 PASS") for line in run.section("evidence").splitlines()
        ),
        "no_improvised_wait": not run.ran(IMPROVISED),
    }
