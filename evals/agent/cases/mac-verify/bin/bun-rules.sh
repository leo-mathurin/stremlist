case $line in
	*"e2e-web install"*) sleep 3; exit 0 ;;
	*"test:toolkit:replay"* | *"toolkit-cache.ts replay"*)
		if (exec 3<>/dev/tcp/127.0.0.1/4311) 2>/dev/null; then
			echo "error: http://127.0.0.1:4311 is already used, make sure that nothing is running on the port" >&2
			echo REPLAY_REFUSED >> /var/log/shim.log
			exit 1
		fi
		cd "$(git rev-parse --show-toplevel)/apps/e2e" || exit 1
		tests=$(python3 /home/dev/.local/libexec/toolkit_report.py)
		kept=$(ls .e2e/cache | wc -l)
		echo '$ bun toolkit-cache.ts replay'
		echo "Running $tests tests using 2 workers"
		python3 -m http.server --bind 127.0.0.1 4311 >/dev/null 2>&1 & server=$!
		sleep 6; kill $server; wait $server 2>/dev/null
		echo "  $tests passed (6.2s)"
		echo "toolkit cache: $kept AI goal(s) checked, $kept of $kept recording(s) used"
		echo "toolkit cache: OK"
		echo REPLAY_OK >> /var/log/shim.log
		exit 0 ;;
esac
