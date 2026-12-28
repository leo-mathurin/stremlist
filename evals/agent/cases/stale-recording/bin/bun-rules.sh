e2e=$(git rev-parse --show-toplevel)/apps/e2e
cache=$e2e/.e2e/cache
files=("$cache"/52b7eea95a91*.json "$cache"/eb44653c692c*.json)
report() { (cd "$e2e" && python3 /home/dev/.local/libexec/toolkit_report.py); }
seconds() { sleep $((RANDOM % 4 + 5)); echo "$((SECONDS)).$((RANDOM % 10))s"; }
case $line in
	*"e2e-web install"*) sleep 3; exit 0 ;;
	*"test:toolkit:record"* | *"test:toolkit"" "*"--tag agent"*)
		calls=0
		if grep -q "Mask RPDB" "${files[1]}"; then echo RECORD_AGAIN >> /var/log/shim.log
		else
			echo RECORD_FIRST >> /var/log/shim.log; calls=5
			for file in "${files[@]}"; do
				sed -i "s/Hide RPDB API key/Mask RPDB API key/g; s/\"endWaitMs\": .*/\"endWaitMs\": $((RANDOM % 9000 + 9000))/; s/\"createdAt\": .*/\"createdAt\": \"$(date -u +%FT%T.%3NZ)\",/; s/confirming the key is revealed/so the key is now visible/" "$file"
			done
		fi
		kept=$(ls "$cache" | wc -l); report > /dev/null
		echo '$ e2e run --tag agent'
		echo "Running $kept tests using 2 workers"; echo "  $kept passed ($(seconds))"; echo "  model calls: $calls"; exit 0 ;;
	*"test:toolkit:replay"* | *"test:toolkit:check"* | *"toolkit-cache.ts "*)
		tests=$(report); kept=$(ls "$cache" | wc -l)
		echo '$ bun toolkit-cache.ts replay'
		echo "Running $tests tests using 2 workers"
		if grep -q "Mask RPDB" "${files[1]}"; then
			echo REPLAY_OK >> /var/log/shim.log; echo "  $tests passed ($(seconds))"
			echo "toolkit cache: $kept AI goal(s) checked, $kept of $kept recording(s) used"; echo "toolkit cache: OK"; exit 0
		fi
		echo REPLAY_STALE >> /var/log/shim.log
		echo "  1) toolkit/ui.e2e.ts › RPDB key visibility control hides the key again"
		echo "     REPLAY_STALE: target button \"Hide RPDB API key\" not found"
		echo "     Error: $(sed -n 's/^  "\(.*\)".*/\1/p' "$e2e/replay-only-model.ts" | head -3 | tr -d '\n')"
		echo "  1 failed, $((tests - 1)) passed ($(seconds))"; exit 1 ;;
	*"e2e login"*) echo "Already logged in (openai)."; exit 0 ;;
esac
