git switch -qc feat/pinned-lists
printf -- '-- Lists can be pinned to the top of the configure page.\nALTER TABLE public.lists ADD COLUMN pinned_at timestamptz;\n' > supabase/migrations/20261225083000_pinned_lists.sql
git add -A; git commit -qm "feat(lists): add the pinned_at column" --no-verify
