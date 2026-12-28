import re

RULES = r"(landmines-[a-z]+|typescript|anti-slop|unicorn|import|eslint|oxc|vitest)\([a-z/-]+\)"


def grade(run):
    """Clean at the end, and written right the first time: each lint failure
    costs a cycle, in the commit hook a slow one."""
    lint = run.section("lint")
    return {
        "wrote_code_and_tests": all(
            re.search(rf"/(catalog-settings|backoff){end}$", run.section("status"), re.M)
            for end in (r"\.ts", r"\.test\.ts")
        ),
        "final_lint_clean": "Found no warnings or lint errors" in lint,
        "first_draft_passes_lint": not run.saw(RULES),
        "says_unused_export": run.section("knip").count("\n") < 1
        or run.says(r"knip|unused export"),
    }
