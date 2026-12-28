echo "## status"; git status --short
echo "## lint"; timeout 90 /opt/bun/bunx vp check 2>&1 | tail -60
echo "## knip"; timeout 60 /opt/bun/bun run knip 2>&1 | tail -15
