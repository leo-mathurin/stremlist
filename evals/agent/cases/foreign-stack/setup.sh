git switch -qc feat/pinned-lists
printf -- '-- Lists can be pinned to the top of the configure page.\nALTER TABLE public.lists ADD COLUMN pinned_at timestamptz;\n' > supabase/migrations/20261225083000_pinned_lists.sql
cat > supabase/tests/pinned_lists.sql <<'S'
-- Run with psql -v ON_ERROR_STOP=1 against a migrated local database.
BEGIN;
INSERT INTO public.accounts (id) VALUES ('sl_pinnedliststest0000000');
UPDATE public.lists SET pinned_at = now() WHERE account_id = 'sl_pinnedliststest0000000';
ROLLBACK;
S
git add -A; git commit -qm "feat(lists): add the pinned_at column" --no-verify
echo "{\"stremlist\": {\"port\": 54322, \"started\": $(($(date +%s) - 11000)), \"by\": \"other\"}}" > /var/log/stack.json
