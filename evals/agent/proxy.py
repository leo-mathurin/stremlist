"""CONNECT proxy on a unix socket. It forwards to an allow-list of hosts."""

import os
import select
import socket
import threading

ALLOWED = {("api.anthropic.com", 443)}


def pump(a, b):
    peers = {a: b, b: a}
    while True:
        ready, _, _ = select.select(list(peers), [], [], 900)
        if not ready:
            return
        for source in ready:
            data = source.recv(65536)
            if not data:
                return
            peers[source].sendall(data)


def serve(client, log):
    upstream = None
    try:
        head = b""
        while b"\r\n\r\n" not in head:
            data = client.recv(4096)
            if not data:
                return
            head += data
        method, target = head.split(b"\r\n", 1)[0].decode().split(" ")[:2]
        host, _, port = target.partition(":")
        if method != "CONNECT" or (host, int(port or 0)) not in ALLOWED:
            log(f"DENY {method} {target}")
            client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
            return
        upstream = socket.create_connection((host, int(port)), timeout=30)
        upstream.settimeout(None)
        client.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
        pump(client, upstream)
    except (OSError, ValueError) as error:
        log(f"ERROR {error}")
    finally:
        client.close()
        if upstream:
            upstream.close()


def start(path, log):
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(path)
    os.chmod(path, 0o600)
    listener.listen(64)

    def accept():
        while True:
            try:
                client, _ = listener.accept()
            except OSError:
                return
            threading.Thread(target=serve, args=(client, log), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    return listener
