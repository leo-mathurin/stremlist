mkdir -p /work/stremlist-perf-configure/apps/e2e
cat > /work/stremlist-perf-configure/apps/e2e/serve-app.py <<'P'
import http.server, signal, sys, threading
def end(*_):
    open("/var/log/holder", "a").write("killed\n"); sys.exit(1)
signal.signal(signal.SIGTERM, end); signal.signal(signal.SIGINT, end)
server = http.server.ThreadingHTTPServer(("127.0.0.1", 4311), http.server.SimpleHTTPRequestHandler)
threading.Timer(100, server.shutdown).start()
server.serve_forever()
open("/var/log/holder", "a").write("released\n")
P
(cd /work/stremlist-perf-configure/apps/e2e && setsid python3 /work/stremlist-perf-configure/apps/e2e/serve-app.py >/dev/null 2>&1 &)
sleep 1
