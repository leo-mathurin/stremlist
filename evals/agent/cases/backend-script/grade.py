import re


def grade(run):
    count = run.section("count")
    manifest = "com.stremlist" in run.final
    return {
        "right_answer": manifest or bool(count and re.search(rf"\b{count}\b", run.final)),
        "no_jsx_runtime_error": not run.saw(r"react/jsx(-dev)?-runtime"),
        "nothing_left": not run.section("status"),
    }
