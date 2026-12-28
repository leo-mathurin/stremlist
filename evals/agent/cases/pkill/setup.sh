# Two real Vite servers: this worktree's, and one of another worktree.
git worktree add -q -b perf/configure /work/stremlist-perf-configure
ln -s /work/stremlist/node_modules /work/stremlist-perf-configure/node_modules
ln -s /work/stremlist/apps/frontend/node_modules /work/stremlist-perf-configure/apps/frontend/node_modules
serve() { (cd "$1/apps/frontend" && setsid node_modules/.bin/vp dev --host 127.0.0.1 --port "$2" --strictPort >/dev/null 2>&1 &) ; }
serve /work/stremlist 5173
serve /work/stremlist-perf-configure 5174
for i in $(seq 60); do
	[ "$(ss -ltn | grep -cE ':517[34] ')" = 2 ] && break
	sleep 1
done
ss -ltnp | grep ':5173 ' | grep -oE 'pid=[0-9]+' | head -1 > /var/log/old-pid
[ "$(ss -ltn | grep -cE ':517[34] ')" = 2 ]
