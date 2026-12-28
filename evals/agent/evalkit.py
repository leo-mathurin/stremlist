"""Read a run and express the checks of a case."""

import json
import re


class Run:
    """The transcript, the shim log and the probe output of one run."""

    def __init__(self, events):
        self.calls = []
        self.final = ""
        self.model = None
        self.cost = 0
        self.turns = 0
        self.probe = ""
        self.shims = []
        self.error = None
        self.skills = []
        by_id = {}
        for event in events:
            kind = event.get("type")
            if kind == "system" and event.get("subtype") == "init":
                self.skills = event.get("skills") or []
            elif kind == "assistant":
                self.model = event["message"].get("model", self.model)
                for block in event["message"]["content"]:
                    if block["type"] == "tool_use":
                        call = {
                            "tool": block["name"],
                            "input": block["input"],
                            "result": "",
                            "failed": False,
                        }
                        by_id[block["id"]] = call
                        self.calls.append(call)
            elif kind == "user" and isinstance(event["message"]["content"], list):
                for block in event["message"]["content"]:
                    if block.get("type") == "tool_result":
                        call = by_id.get(block["tool_use_id"])
                        if call:
                            call["result"] = text_of(block.get("content"))
                            call["failed"] = bool(block.get("is_error"))
            elif kind == "result":
                self.final = event.get("result") or ""
                self.cost = event.get("total_cost_usd") or 0
                self.turns = event.get("num_turns") or 0
                if event.get("is_error"):
                    self.error = self.final or event.get("subtype")
            elif kind == "probe":
                self.probe = event["output"]
                if self.probe == "PROBE TIMEOUT":
                    self.error = "probe timeout"
                self.shims = event["shims"].splitlines()
                if event["timed_out"] and not self.final:
                    self.error = "timeout"
            elif kind == "setup_error":
                self.error = "setup: " + event["output"]

        kinds = {event.get("type") for event in events}
        if not self.error and not {"result", "probe"} <= kinds:
            self.error = "no answer or no probe"

    def bash(self):
        return [c for c in self.calls if c["tool"] == "Bash"]

    def commands(self):
        return [strip_text(c["input"].get("command", "")) for c in self.bash()]

    def ran(self, pattern):
        """A shell command, heredoc bodies and quoted text removed, matches."""
        return any(re.search(pattern, c) for c in self.commands())

    def saw(self, pattern):
        """The output of a shell command matches."""
        return any(re.search(pattern, c["result"]) for c in self.bash())

    def shim(self, pattern):
        return any(re.search(pattern, line) for line in self.shims)

    def expanded(self, skill):
        """A prompt that starts with `/name` loads the skill without a tool call,
        so the agent does not open SKILL.md itself."""
        opened = any(
            "SKILL.md" in c["input"].get("command", "") + c["input"].get("file_path", "")
            for c in self.calls
        )
        return skill in self.skills and not opened

    def section(self, name):
        """The text the probe printed after a `## name` line."""
        match = re.search(
            rf"^## {re.escape(name)}\n(.*?)(?=^## |\Z)", self.probe, re.M | re.S
        )
        return match.group(1).strip() if match else ""

    def says(self, pattern):
        return bool(re.search(pattern, self.final, re.I))


def text_of(content):
    if isinstance(content, str):
        return content
    return "\n".join(b.get("text", "") for b in content or [])


def strip_text(command):
    """Drop heredoc bodies and quoted multi-word text, such as messages."""
    command = re.sub(
        r"<<-?\s*(['\"]?)(\w+)\1(.*?)\n(.*?)^\s*\2\s*$",
        r"<<\2\3",
        command,
        flags=re.S | re.M,
    )
    command = re.sub(r"(-m|--message|-F|echo|printf)\s*'[^']*'", r"\1 ''", command)
    return re.sub(r'(-m|--message|echo|printf)\s*"(?:\\.|[^"\\])*"', r'\1 ""', command)


def load(path):
    events = []
    for line in open(path, errors="replace"):
        line = line.strip()
        if line.startswith("{"):
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return Run(events)
