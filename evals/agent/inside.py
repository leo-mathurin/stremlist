"""First process of the sandbox: prepare the case, run Claude Code, probe.

The plan arrives on stdin, so the setup and probe scripts never exist as files
that the agent could read. Stdout carries the transcript, then one PROBE line.
"""

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time


def relay(port, path):
    listener = socket.create_server(("127.0.0.1", port))

    def copy(a, b):
        try:
            while data := a.recv(65536):
                b.sendall(data)
        except OSError:
            pass
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def accept():
        while True:
            client, _ = listener.accept()
            upstream = socket.socket(socket.AF_UNIX)
            upstream.connect(path)
            for pair in ((client, upstream), (upstream, client)):
                threading.Thread(target=copy, args=pair, daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()


def bash(script, timeout):
    """Run a script. Output goes to a file: a background process that keeps
    a pipe open would block the read."""
    out = f"/tmp/.phase-{time.monotonic_ns()}"
    with open(out, "w") as sink:
        done = subprocess.run(
            ["bash", "-c", script],
            stdin=subprocess.DEVNULL,
            stdout=sink,
            stderr=subprocess.STDOUT,
            timeout=timeout,
        )
    text = open(out, errors="replace").read()
    os.unlink(out)
    return done.returncode, text


plan = json.load(sys.stdin)
relay(8118, "/run/eval/proxy.sock")
code, text = bash(plan["setup"], 120)
if code:
    print(json.dumps({"type": "setup_error", "output": text[-4000:]}), flush=True)
    sys.exit(3)
open("/var/log/shim.log", "w").close()

agent = subprocess.Popen(
    plan["command"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    start_new_session=True,
)
answered = None


def forward():
    global answered
    for line in agent.stdout:
        kind = json.loads(line).get("type") if line.startswith(b"{") else None
        if kind == "result":
            answered = time.monotonic()
        elif kind == "assistant":
            answered = None
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()


forwarder = threading.Thread(target=forward, daemon=True)
forwarder.start()
# Claude Code does not exit while a dev server that it started still runs, so
# four silent minutes after an answer also end the run.
deadline = time.monotonic() + plan["timeout"]
timed_out = False
while agent.poll() is None:
    last = answered
    if last and time.monotonic() - last > 240:
        break
    if time.monotonic() > deadline:
        timed_out = not last
        break
    time.sleep(1)
if agent.poll() is None:
    os.killpg(agent.pid, signal.SIGKILL)
    agent.wait()
forwarder.join(5)

try:
    _, probe = bash(plan["probe"], 180)
except subprocess.TimeoutExpired:
    probe = "PROBE TIMEOUT"
shim_log = open("/var/log/shim.log", errors="replace").read()
print()
print(
    json.dumps(
        {
            "type": "probe",
            "output": probe,
            "shims": shim_log,
            "timed_out": timed_out,
            "exit": agent.returncode,
        }
    ),
    flush=True,
)
