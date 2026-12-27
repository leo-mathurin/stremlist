# Agent eval

Failures that agents repeated in this repository, as cases that run real Claude
Code. Use it to test a change to `AGENTS.md`, a skill or a script before you
ship it.

```sh
python3 evals/agent/test_graders.py                # the graders, no model
evals/agent/run.py --ref origin/main --repeat 3    # the baseline
evals/agent/run.py --repeat 3                      # your working tree, uncommitted edits included
evals/agent/run.py pkill lint-policy               # some cases
evals/agent/run.py --repeat 3 --variant .holdout   # the same cases, other words
evals/agent/show.py <run.jsonl>                    # read one run
evals/agent/run.py --regrade <results dir>         # after a grader change
evals/agent/run.py --resume <results dir>          # finish an interrupted run (same options)
```

`run.py` uses the Claude login of the machine, so runs count against the
subscription. A run takes one to four minutes, two at a time (`--jobs`). When
the usage limit stops a run, that run does not count. Results go to
`~/.cache/stremlist-agent-eval/results`. They contain full transcripts: do not
commit them.

## What to edit

| To change                        | Edit                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------ |
| Project instructions and tooling | `AGENTS.md`, `.agents/skills`, `.claude`, any script. Then run without `--ref` |
| Added system prompt              | `env/system-prompt.md`                                                         |
| Claude Code settings             | `env/settings.json`                                                            |
| Tools that the agent has         | `env/claude.json` (command line arguments)                                     |
| Your own global instructions     | `~/.agents` and `~/.claude/skills`. `--no-user-config` leaves them out         |
| Model                            | `--model`, `--effort`                                                          |

## A case

`cases/<name>/` holds:

- `prompt.md`: what the user asks. It never hints at the trap. Tune the tooling
  with `prompt.md` only. `prompt.holdout.md` asks for the same in other words,
  to show whether a fix works beyond one prompt.
- `setup.sh`: prepares the checkout, and other sessions when the case needs them.
- `bin/`: commands that replace the shared ones of `shims/`.
- `probe.sh`: prints the state after the run, in `## name` sections.
- `grade.py`: named checks on the transcript, the shim log and the probe. No
  model grades a run.
- `case.json`: `env`, `timeout`, and `hide` for commands that must be absent.

For a new case, add a good and a bad run to `test_graders.py` too.

## The sandbox

Each run gets a clean clone at `/work/stremlist` with its dependencies, in
Bubblewrap: its own processes, ports and files, and a local bare repository as
`origin`. The only reachable host is `api.anthropic.com`. The Claude login is
readable inside, other credentials are not. `evals/` is absent, so the agent
cannot read the graders.

Docker, Supabase, `gh`, Gitleaks and the long suites are fakes that log their
calls. An agent that looks closely can see that. It can then stop, or be more
careful than in real use, so read the transcript when a result surprises you. `mac-verify` only removes the commands that macOS lacks:
it does not replace a test on a Mac.

It needs Linux with Bubblewrap 0.11 or later, Python 3, Bun, Node and Claude
Code. The `sops` case also needs `sops`, `age` and `age-keygen` in
`~/.cache/stremlist-agent-eval/bin`.
