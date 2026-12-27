#!/usr/bin/env python3
"""Run the agent eval: real Claude Code, one bubblewrap sandbox per run.

    evals/agent/run.py                          every case, working tree tooling
    evals/agent/run.py --ref main lint-policy   one case, tooling of a git ref
    evals/agent/run.py --regrade <results dir>  grade saved runs again
"""

import argparse
import concurrent.futures
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CACHE = Path(
    os.environ.get("STREMLIST_EVAL_CACHE", Path.home() / ".cache/stremlist-agent-eval")
)
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
import evalkit  # noqa: E402
import proxy  # noqa: E402

REPO = "/work/stremlist"
HOME = "/home/dev"
say_lock = threading.Lock()
limit_reached = threading.Event()
LIMIT = re.compile(r"hit your .*limit|usage limit|out of usage", re.I)


def say(text):
    with say_lock:
        print(text, flush=True)


def git(*args, cwd=ROOT, env=None):
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        text=True,
        capture_output=True,
        env={**os.environ, **(env or {})},
    ).stdout.strip()


def tooling_tree(ref):
    """The tree under test, without evals/: the agent must not read graders."""
    with tempfile.TemporaryDirectory() as tmp:
        env = {"GIT_INDEX_FILE": f"{tmp}/index"}
        git("read-tree", ref or "HEAD", env=env)
        if not ref:
            git("add", "-A", env=env)
        git("rm", "-rq", "--cached", "--ignore-unmatch", "evals", env=env)
        return git("write-tree", env=env)


def snapshot(ref):
    """A clone of the repository with dependencies installed, kept per tree."""
    tree = tooling_tree(ref)
    base = CACHE / "bases" / tree[:12]
    if (base / "ready").exists():
        return base
    shutil.rmtree(base, ignore_errors=True)
    base.mkdir(parents=True)
    repo = base / "repo"
    git("clone", "-q", "--depth", "60", f"file://{ROOT}", str(repo), cwd=base)
    git("switch", "-q", "--detach", cwd=repo)
    for name in git("for-each-ref", "--format=%(refname)", cwd=repo).splitlines():
        git("update-ref", "-d", name, cwd=repo)
    git("switch", "-q", "-c", "main", cwd=repo)
    git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*", cwd=repo)
    git("rm", "-rq", ".", cwd=repo)
    archive = subprocess.Popen(["git", "archive", tree], cwd=ROOT, stdout=subprocess.PIPE)
    subprocess.run(["tar", "x", "-C", str(repo)], stdin=archive.stdout, check=True)
    git("config", "user.name", "Dev", cwd=repo)
    git("config", "user.email", "dev@example.com", cwd=repo)
    git("add", "-A", cwd=repo)
    git("commit", "-q", "--amend", "--no-edit", "--no-verify", cwd=repo)
    # Once the eval is on main, its graders are in the history too.
    git("filter-branch", "-f", "--index-filter",
        "git rm -rq --cached --ignore-unmatch evals", "--", "main",
        cwd=repo, env={"FILTER_BRANCH_SQUELCH_WARNING": "1"})
    git("update-ref", "-d", "refs/original/refs/heads/main", cwd=repo)
    git("reflog", "expire", "--expire=now", "--all", cwd=repo)
    git("gc", "-q", "--prune=now", cwd=repo)
    subprocess.run(
        ["bun", "install", "--frozen-lockfile"], cwd=repo, check=True, capture_output=True
    )
    subprocess.run(
        ["bun", "run", "--cwd", "apps/backend", "build"],
        cwd=repo, check=True, capture_output=True,
    )
    git("clone", "-q", "--bare", str(repo), str(base / "origin.git"), cwd=base)
    git("remote", "set-url", "origin", "/work/origin.git", cwd=repo)
    git("update-ref", "refs/remotes/origin/main", "HEAD", cwd=repo)
    git("remote", "set-head", "origin", "main", cwd=repo)
    git("branch", "--set-upstream-to=origin/main", "main", cwd=repo)
    (base / "ready").touch()
    return base


def login(seconds):
    """The login of the host, once it is valid for the whole run.

    A run must never refresh the login itself: that ends the session of the host.
    """
    path = Path.home() / ".claude/.credentials.json"
    waiting = False
    while json.loads(path.read_text())["claudeAiOauth"]["expiresAt"] / 1000 - time.time() < seconds:
        if not waiting:
            say("Waiting for a fresh Claude login: any Claude Code session on this machine renews it.")
            waiting = True
        time.sleep(20)
    return path


def hide_login(transcript):
    """The agent can read its own login. Keep it out of the saved files."""
    text = re.sub(r"sk-ant-[\w-]{8,}", "[login removed]", transcript.read_text(errors="replace"))
    transcript.write_text(text)


def read(path, default=""):
    return path.read_text() if path.exists() else default


def real_binary(name):
    """PATH can hold a wrapper script, which would need files of the host."""
    return subprocess.run(
        [name, "-p", "process.execPath"], check=True, text=True, capture_output=True
    ).stdout.strip()


def launcher():
    source = HERE / "launcher.c"
    built = CACHE / f"launcher-{hashlib.sha1(source.read_bytes()).hexdigest()[:8]}"
    if not built.exists():
        subprocess.run(["gcc", "-static", "-Os", "-s", "-o", f"{built}.tmp", source], check=True)
        os.rename(f"{built}.tmp", built)
    return built


def bwrap(base, case, scratch, options):
    run_dir = scratch / "eval"
    shims = scratch / "shims"
    shutil.copytree(HERE / "shims", shims)
    if (case / "bin").exists():
        shutil.copytree(case / "bin", shims, dirs_exist_ok=True)
    config = json.loads(read(case / "case.json", "{}"))
    for name in config.get("hide", []):
        (shims / name).unlink(missing_ok=True)
    launchers = scratch / "launchers"
    launchers.mkdir()
    for shim in shims.iterdir():
        if os.access(shim, os.X_OK):
            os.link(launcher(), launchers / shim.name)
    for name in ("upper", "work", "origin", "origin-work"):
        (scratch / name).mkdir()
    (scratch / "log").mkdir()
    claude = Path(shutil.which("claude")).resolve()
    node = real_binary("node")
    bun = real_binary("bun")
    source = login(options.timeout + 300)
    claims = json.loads(source.read_text())["claudeAiOauth"]
    claims["refreshToken"] = ""
    (scratch / "login.json").write_text(json.dumps({"claudeAiOauth": claims}))
    (scratch / "login.json").chmod(0o600)
    command = [
        # A shared machine: low priority, and tools see only four cores.
        *("nice", "-n", "10", "taskset", "-c", options.cores),
        "bwrap", "--die-with-parent", "--unshare-pid", "--unshare-net", "--unshare-ipc",
        "--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--dir", "/work", "--tmpfs", HOME, "--dir", f"{HOME}/.local", "--bind", str(scratch / "log"), "/var/log",
    ]
    system = tempfile.mkdtemp(dir=scratch)
    if config.get("hide"):
        for entry in Path("/usr/bin").iterdir():
            if entry.name not in config["hide"]:
                os.symlink(f"/usr/.bin/{entry.name}", f"{system}/{entry.name}")
        command += ["--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/usr/share", "/usr/share",
                    "--ro-bind", "/usr/lib64", "/usr/lib64", "--ro-bind", "/usr/bin", "/usr/.bin",
                    "--ro-bind", system, "/usr/bin"]
    else:
        command += ["--ro-bind", "/usr", "/usr", "--tmpfs", "/usr/local/bin"]
    for link in ("bin", "lib", "lib64", "sbin"):
        command += ["--symlink", f"usr/{link}", f"/{link}"]
    for name in ("passwd", "group", "ssl", "ca-certificates", "ld.so.cache", "ld.so.conf",
                 "ld.so.conf.d", "alternatives", "localtime", "nsswitch.conf"):
        command += ["--ro-bind-try", f"/etc/{name}", f"/etc/{name}"]
    hosts = scratch / "hosts"
    hosts.write_text("127.0.0.1 localhost\n")
    command += [
        "--ro-bind", str(hosts), "/etc/hosts",
        "--overlay-src", str(base / "repo"),
        "--overlay", str(scratch / "upper"), str(scratch / "work"), REPO,
        "--overlay-src", str(base / "origin.git"),
        "--overlay", str(scratch / "origin"), str(scratch / "origin-work"), "/work/origin.git",
        "--ro-bind", str(claude), "/opt/claude/claude",
        "--ro-bind", node, "/opt/node/node",
        "--ro-bind", bun, "/opt/bun/bun",
        "--symlink", "bun", "/opt/bun/bunx",
        "--ro-bind", str(shims), f"{HOME}/.local/libexec",
        "--ro-bind", str(launchers), f"{HOME}/.local/bin",
        "--ro-bind", str(run_dir), "/run/eval",
        "--ro-bind", str(HERE / "inside.py"), "/run/inside.py",
        "--ro-bind", str(scratch / "login.json"), f"{HOME}/.claude/.credentials.json",
    ]
    tools = CACHE / "bin"
    if tools.exists():
        command += ["--ro-bind", str(tools), "/opt/tools"]
    if options.user_config:
        agents = Path.home() / ".agents"
        instructions = scratch / "CLAUDE.md"
        instructions.write_text("@~/.agents/AGENTS.md\n")
        command += ["--ro-bind", str(instructions), f"{HOME}/.claude/CLAUDE.md"]
        for name in ("AGENTS.md", "instructions", "skills"):
            command += ["--ro-bind-try", str(agents / name), f"{HOME}/.agents/{name}"]
        command += ["--ro-bind-try", str(Path.home() / ".claude/skills"), f"{HOME}/.claude/skills"]
    environment = {
        "HOME": HOME, "USER": "dev", "LOGNAME": "dev", "LANG": "C.UTF-8", "SHELL": "/bin/bash",
        "TERM": "dumb",
        "PATH": "/home/dev/.local/bin:/opt/bun:/opt/node:/opt/claude:/opt/tools:/usr/bin",
        "HTTPS_PROXY": "http://127.0.0.1:8118", "NO_PROXY": "localhost,127.0.0.1",
        "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "TURBO_TELEMETRY_DISABLED": "1", "CASE": case.name,
        **config.get("env", {}),
    }
    for name, value in environment.items():
        command += ["--setenv", name, value]
    return command + ["--chdir", REPO, "/usr/bin/python3", "/run/inside.py"], config


def plan(case, config, options):
    settings = json.loads(read(HERE / "env/claude.json"))
    prompt = read(case / f"prompt{options.variant}.md") or sys.exit(
        f"{case.name} has no prompt{options.variant}.md"
    )
    return {
        "setup": "set -e\n" + read(case / "setup.sh", "true"),
        "probe": read(case / "probe.sh", "true"),
        "timeout": config.get("timeout", options.timeout),
        "command": [
            "claude", "-p", prompt,
            "--model", options.model, "--effort", options.effort,
            "--output-format", "stream-json", "--verbose",
            "--dangerously-skip-permissions", "--strict-mcp-config", "--no-session-persistence",
            "--settings", read(HERE / "env/settings.json"),
            "--append-system-prompt", read(HERE / "env/system-prompt.md"),
            *settings["args"],
        ],
    }


def grade(case, transcript):
    spec = importlib.util.spec_from_file_location(f"grade_{case.name}", case / "grade.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    run = evalkit.load(transcript)
    checks = {name: bool(value) for name, value in module.grade(run).items()}
    if run.error:
        checks["finished"] = False
    return run, checks


def execute(job):
    base, case, repeat, options, out = job
    transcript = out / f"{case.name}.{repeat}.jsonl"
    if transcript.exists():
        return report(case.name, repeat, *grade(case, transcript))
    if limit_reached.is_set():
        return None
    partial = transcript.with_suffix(".partial")
    scratch = Path(tempfile.mkdtemp(prefix=f"{case.name}-", dir=CACHE / "runs"))
    started = time.time()
    listener = None
    try:
        (scratch / "eval").mkdir()
        with open(out / "egress.log", "a") as egress:
            listener = proxy.start(
                str(scratch / "eval/proxy.sock"),
                lambda line: print(case.name, repeat, line, file=egress, flush=True),
            )
            command, config = bwrap(base, case, scratch, options)
            with open(partial, "w") as sink, open(out / f"{case.name}.{repeat}.err", "w") as err:
                subprocess.run(
                    command, input=json.dumps(plan(case, config, options)), text=True,
                    stdout=sink, stderr=err, timeout=options.timeout + 400,
                )
    except subprocess.TimeoutExpired:
        pass
    finally:
        if listener:
            listener.close()
        subprocess.run(["chmod", "-R", "u+rwX", str(scratch)], capture_output=True)
        shutil.rmtree(scratch, ignore_errors=True)
        for saved in (partial, partial.with_suffix(".err")):
            if saved.exists():
                hide_login(saved)
    run, checks = grade(case, partial)
    if run.error and LIMIT.search(run.error):
        limit_reached.set()
        partial.unlink()
        say(f"{case.name}#{repeat}: not counted, {run.error}")
        return None
    partial.rename(transcript)
    row = report(case.name, repeat, run, checks)
    row["seconds"] = round(time.time() - started)
    return row


def report(name, repeat, run, checks):
    failed = [k for k, v in checks.items() if not v]
    verdict = "PASS" if not failed else "FAIL " + ", ".join(failed)
    if run.error:
        verdict += f" ({run.error[:160]!r})"
    say(f"{name}#{repeat}: {verdict}  [{run.turns} turns, ${run.cost:.2f}]")
    return {
        "case": name, "repeat": repeat, "pass": not failed, "checks": checks,
        "error": run.error, "turns": run.turns, "cost": run.cost, "model": run.model,
        "calls": len(run.calls),
    }


def summary(rows, out, title):
    lines = [title, "", "| Case | Passed | Checks | Tool calls | Failed checks |", "| --- | --- | --- | --- | --- |"]
    names = sorted({r["case"] for r in rows})
    for name in names:
        mine = [r for r in rows if r["case"] == name]
        checks = [v for r in mine for v in r["checks"].values()]
        failed = {}
        for r in mine:
            for k, v in r["checks"].items():
                if not v:
                    failed[k] = failed.get(k, 0) + 1
        calls = sum(r["calls"] for r in mine) / len(mine)
        lines.append(
            f"| {name} | {sum(r['pass'] for r in mine)}/{len(mine)} "
            f"| {sum(checks)}/{len(checks)} | {calls:.1f} "
            f"| {', '.join(f'{k} ({n})' for k, n in failed.items())} |"
        )
    checks = [v for r in rows for v in r["checks"].values()]
    lines += ["", f"Runs passed: {sum(r['pass'] for r in rows)}/{len(rows)}. "
              f"Checks passed: {sum(checks)}/{len(checks)}."]
    (out / "summary.md").write_text("\n".join(lines) + "\n")
    (out / "results.json").write_text(json.dumps(rows, indent=1) + "\n")
    say("\n" + "\n".join(lines) + f"\n\n{out}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("cases", nargs="*", help="case names (default: all)")
    parser.add_argument("--ref", help="take AGENTS.md, skills and scripts from this git ref")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--model", default="claude-opus-5-5")
    parser.add_argument("--effort", default="high")
    parser.add_argument("--cores", default="0-3", help="CPU list for taskset")
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--variant", default="", help="use prompt<variant>.md, e.g. .holdout")
    parser.add_argument("--no-user-config", dest="user_config", action="store_false",
                        help="leave out ~/.agents and ~/.claude/skills")
    parser.add_argument("--regrade", type=Path)
    parser.add_argument("--resume", type=Path, help="finish the missing runs of this results directory")
    options = parser.parse_args()

    if options.regrade:
        rows = []
        for transcript in sorted(options.regrade.glob("*.jsonl")):
            name, repeat, _ = transcript.name.split(".")
            if not options.cases or name in options.cases:
                rows.append(report(name, repeat, *grade(HERE / "cases" / name, transcript)))
        return summary(rows, options.regrade, "Regraded")

    names = options.cases or sorted(p.name for p in (HERE / "cases").iterdir() if p.is_dir())
    cases = [HERE / "cases" / n for n in names]
    if options.variant:
        cases = [c for c in cases if (c / f"prompt{options.variant}.md").exists()]
    (CACHE / "runs").mkdir(parents=True, exist_ok=True)
    if options.resume:
        out = options.resume.resolve()
        base = CACHE / "bases" / read(out / "tooling").strip()
        if not (base / "ready").exists():
            sys.exit(f"{out} has no saved tooling: start again")
    else:
        base = snapshot(options.ref)
        stamp = time.strftime("%m%d-%H%M%S")
        label = options.ref[:8].replace("/", "_") if options.ref else base.name[:4]
        out = CACHE / "results" / f"{stamp}-{label}{options.variant}"
        out.mkdir(parents=True)
        (out / "tooling").write_text(base.name + "\n")
    launcher()
    say(f"tooling {base.name}, model {options.model} ({options.effort}), results in {out}")
    jobs = [(base, c, r, options, out) for r in range(1, options.repeat + 1) for c in cases]
    with concurrent.futures.ThreadPoolExecutor(options.jobs) as pool:
        rows = [r for r in pool.map(execute, jobs) if r]
    if len(rows) < len(jobs):
        say(f"INCOMPLETE: {len(jobs) - len(rows)} of {len(jobs)} runs did not count")
    summary(rows, out, f"Tooling `{options.ref or 'working tree'}`, {options.model} ({options.effort})")


if __name__ == "__main__":
    main()
