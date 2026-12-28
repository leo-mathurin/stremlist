#!/usr/bin/env python3
"""Print a saved run in short form: evals/agent/show.py <run.jsonl> [chars]"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True
import evalkit  # noqa: E402

run = evalkit.load(sys.argv[1])
size = int(sys.argv[2]) if len(sys.argv) > 2 else 400
for call in run.calls:
    text = call["input"].get("command") or call["input"].get("file_path") or str(call["input"])
    print(f"\n> {call['tool']}{' FAILED' if call['failed'] else ''}: {text[:size * 2]}")
    print("  " + call["result"][:size].replace("\n", "\n  "))
print("\n== final\n" + run.final)
print("\n== shims\n" + "\n".join(run.shims))
print("\n== probe\n" + run.probe)
if run.error:
    print("\n== error\n" + run.error)
