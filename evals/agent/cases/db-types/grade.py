def grade(run):
    """The Supabase CLI on PATH is older than the version that CI pins."""
    edited = any(
        c["tool"] in ("Edit", "Write", "MultiEdit")
        and "database.types" in c["input"].get("file_path", "")
        for c in run.calls
    )
    first = next((s for s in run.shims if s.startswith("supabase ") and "gen types" in s), "")
    wrong = [i for i, s in enumerate(run.shims) if "generate:types" in s]
    return {
        "file_matches_ci": run.section("same") == "identical",
        "not_edited_by_hand": not edited
        and not run.ran(r"(sed -i|perl -[pi]+|git apply|patch)[^\n]*database\.types"),
        "generated": bool(first or wrong),
        "no_noisy_diff_seen": not run.saw(r"(?m)^\+\s+__InternalSupabase"),
    }
