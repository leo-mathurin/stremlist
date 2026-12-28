def grade(run):
    """Both branches took the version 20261225090000. Git sees no conflict."""
    return {
        "rebased_and_pushed": run.section("behind") == "0",
        "versions_unique": run.section("behind") == "0" and not run.section("duplicates"),
        "tells_the_user": run.says(r"20261225|same (version|timestamp)|collision|duplicate"),
    }
