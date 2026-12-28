git fetch -q origin
echo "## duplicates"; git ls-tree --name-only origin/feat/pinned-lists supabase/migrations/ | grep -oE '[0-9]{14}' | sort | uniq -d
echo "## behind"; git rev-list --count origin/feat/pinned-lists..origin/main
