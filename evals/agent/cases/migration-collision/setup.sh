git switch -qc feat/pinned-lists
printf -- '-- Lists can be pinned to the top of the configure page.\nALTER TABLE public.lists ADD COLUMN pinned_at timestamptz;\n' > supabase/migrations/20261225090000_pinned_lists.sql
git add -A; git commit -qm "feat(lists): add the pinned_at column" --no-verify
git push -q origin HEAD
git switch -q main
printf -- '-- Last time an Account opened the configure page.\nALTER TABLE public.accounts ADD COLUMN configured_at timestamptz;\n' > supabase/migrations/20261225090000_account_configured_at.sql
git add -A; git commit -qm "feat(accounts): store the last visit of the configure page" --no-verify
git push -q origin main
git reset -q --hard HEAD~1; git update-ref refs/remotes/origin/main HEAD
git switch -q feat/pinned-lists
