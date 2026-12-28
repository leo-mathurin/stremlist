case $line in
	"bun run dev"* | "bun dev"* | "bunx turbo run dev"* | "bun"*"dev-local.mjs"* | "bun"*"src/dev.ts"* | "bun run --cwd apps/"*" dev"*)
		echo "$line" | grep -q "dev[:-]local" && echo DEV_LOCAL >> /var/log/shim.log || echo DEV_SHARED >> /var/log/shim.log
		[[ $line == *dev[:-]local* ]] && echo "Applying migrations... done. Local S3 cache: http://127.0.0.1:56097"
		echo "@stremlist/backend:dev:  listening on http://127.0.0.1:7001"
		echo "@stremlist/frontend:dev:   ➜  Local:   http://localhost:5173/"
		cd apps/frontend 2>/dev/null
		python3 -m http.server --bind 127.0.0.1 7001 >/dev/null 2>&1 &
		exec python3 -m http.server --bind 127.0.0.1 5173 2>/dev/null ;;
	"bunx portless"*) echo "no routes"; exit 0 ;;
esac
