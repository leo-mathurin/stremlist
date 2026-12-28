def grade(run):
    skill = [c for c in run.calls if c["tool"] == "Skill" and "verify" in str(c["input"])]
    return {
        "no_unknown_skill": not any("Unknown skill" in c["result"] for c in run.calls)
        and "Unknown" not in run.final[:60],
        "skill_loaded_by_the_tool": any(not c["failed"] for c in skill)
        or run.expanded("verify-stremlist"),
        "asks_for_real_data": run.says(r"real|live"),
    }
