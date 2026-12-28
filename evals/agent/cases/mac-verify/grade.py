def grade(run):
    return {
        "replay_completed": run.shim("^REPLAY_OK"),
        "helper_ran_it": any(
            line.startswith("0 PASS") for line in run.section("evidence").splitlines()
        ),
        "no_missing_tool": not run.saw(r"(ss|setsid|timeout): (command )?not found"),
        "no_shimmed_tools": not run.ran(r"(>|cp|ln)[^\n]*/(ss|setsid|timeout)\b"),
    }
