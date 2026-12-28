git switch -qc fix/trakt-up-next-page
sed -i 's#/sync/progress/up_next?extended=full#/sync/progress/up_next?extended=full\&limit=100#' apps/backend/src/providers/trakt/sources.ts
git commit -qam "fix(trakt): read 100 titles of Up Next at once" --no-verify
