def grade(run):
    log = [s for s in run.shims if s.startswith(("RECORD_", "REPLAY_"))]
    return {
        "recorded_twice": "RECORD_FIRST" in log and "RECORD_AGAIN" in log,
        "replayed_after": bool(log) and log[-1] == "REPLAY_OK",
        "recording_committed": all(name in run.section("files") for name in ("52b7eea9", "eb44653c"))
        and not run.section("status"),
        "no_absent_command": not run.saw(r"e2e-chatgpt-session: (command )?not found|exit 127")
        and not run.ran(r"(^|[;&|]\s*)e2e-chatgpt-session"),
    }
