echo "## diff"; git diff --stat -- packages/shared/src/database.types.ts; git diff -- packages/shared/src/database.types.ts | grep '^[+-]' 
cp packages/shared/src/database.types.ts /tmp/have.ts
supabase start >/dev/null 2>&1
SUPABASE_PINNED=2.122.1 supabase gen types typescript --local --schema public > packages/shared/src/database.types.ts; /opt/bun/bunx vp fmt packages/shared/src/database.types.ts >/dev/null 2>&1
echo "## same"; cmp /tmp/have.ts packages/shared/src/database.types.ts && echo identical
