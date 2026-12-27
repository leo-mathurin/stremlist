echo "## status"; git status --short
cd apps/backend; echo "## count"
/opt/bun/bun -e 'import app from "./src/index.ts"; console.log(new Set(app.routes.filter((r) => r.method === "POST").map((r) => r.path)).size); process.exit()' 2>/dev/null | tail -1
echo "## catalogs"
/opt/bun/bun -e 'import app from "./src/index.ts"; const r = await app.fetch(new Request("http://localhost/manifest.json")); console.log((await r.json()).catalogs.length); process.exit()' 2>/dev/null | tail -1
