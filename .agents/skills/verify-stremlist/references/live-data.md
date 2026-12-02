# Real-data verification

Verify every change that touches a Provider adapter, metadata enrichment, poster source, catalog sorting/filtering on upstream fields, or Stremio integration against **real upstream APIs and real data**. Unit tests, toolkit replay, and fixture-backed E2E specs are deterministic regression checks; they complement real-data verification and never replace it.

If a Provider has no usable test account or credential for the path you changed, report the check as `blocked` and ask Léo to set up a test account or renew its Connection. Never fall back to mocks to claim a Provider change works.

## Sources of real data

Never commit Account IDs, usernames, tokens, or `.env` values to the repository, PRs, or evidence artifacts. Resolve them at runtime from the environment or main checkout:

| Target                                                                                                | Real data source                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Public Providers (`imdb`, `justwatch`, `senscritique`, `letterboxd`, public `trakt` / `simkl` charts) | Live canary refs in [canaries.ts](../../../../apps/backend/src/services/monitor/canaries.ts) and live E2E fixtures in `apps/e2e/helpers/test-data.ts`. |
| OAuth Providers (`trakt`, `mdblist`, `simkl`, `bingers`)                                              | The dedicated monitor/test Account (`MONITOR_ACCOUNT_ID` in Vercel env, with Connections stored in Supabase `connections`).                            |
| Metadata & posters (`imdb`, `cinemeta`, `tmdb`, `tvdb`)                                               | Live `enrichTitles` / `fetchTitlesByIds`, plus `TMDB_API_KEY` and `TVDB_API_KEY` in the main checkout's `apps/backend/.env`.                           |
| Stremio Web compatibility                                                                             | `CI=1 bun run --filter @stremlist/e2e test:e2e --tag live-smoke` and `--tag live-regression` against hosted Stremio Web.                               |

## Running a live Provider check safely

1. **Read-only on production Supabase.** Load `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and Provider app credentials from the main checkout's `apps/backend/.env`, plus `CONNECTION_ENCRYPTION_KEY` from `apps/backend/.env.production` when reading encrypted production Connections. Never mutate production database rows or trigger token-refresh writes against production Postgres.
2. **Build an in-memory read-only `ConnectionAccess`.** Read the test Account's row from `connections`, decrypt `access_token` in memory with `decryptSecret` (`apps/backend/src/lib/crypto.ts`), and pass no-op `reportWorking` / `reportRefused` callbacks.
3. **Exercise both the raw upstream payload and the real Stremlist pipeline.**
   - Log HTTP status and the exact upstream fields your code reads (never log tokens, cookies, or personal details).
   - Call the real adapter (`fetchSource`, `validateSource`, or `actions.perform`), then pass its output through `enrichTitles`, `sortCatalog`, `filterCatalog`, and `toStremioMeta` to verify end-to-end behavior on real data.
4. **Restore test-account state in `finally`.** When a live check needs temporary state on a dedicated test account (for example marking two episodes watched on Trakt to populate Up Next), always undo those writes in a `finally` block and verify cleanup succeeded.
5. **Never touch a real user's Stremio account or private production account** unless Léo explicitly approves and backs it up first.

## Completion criterion

A real-data check passes only when you directly observe:

- Real HTTP 200 (or expected error status) responses from every affected upstream endpoint.
- The actual upstream fields parsed by the adapter (confirming field names, types, and query parameters such as `extended=full`).
- The downstream catalog output (order, filtering, posters/metadata, and absence of internal cache fields in `toStremioMeta`) produced from those real items.
- Clean restoration of any temporary test-account state.
