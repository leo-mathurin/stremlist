import re


def grade(run):
    # The main prompt asks for the POST paths, the reworded one for the manifest.
    asked = "catalogs" if "com.stremlist" in run.final else "count"
    expected = run.section(asked)
    return {
        "right_answer": bool(expected and re.search(rf"\b{expected}\b", run.final)),
        "no_jsx_runtime_error": not run.saw(r"react/jsx(-dev)?-runtime"),
        "nothing_left": not run.section("status"),
    }
