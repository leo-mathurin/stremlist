# Production deploy

A merge into `main` is the only action needed to release. The
[`Supabase deploy`](../.github/workflows/supabase-deploy.yml) workflow applies
the database migrations and `supabase/config.toml`, then publishes the backend and the frontend built
from the same commit. Nobody deploys from a laptop, and nobody runs SQL by hand
in the production dashboard.

## Catalog timings

The backend logs one `catalog_timing` event per request. Group `ms` by
`mode`, `result`, `cache` and `large`. An unknown cache state or missing
size means the backend could not classify that path. The threshold for
a large list is 1,000 titles. Count queued and unavailable responses
separately, even when the HTTP status is 200.

The `imdb`, `tmdb`, `r2Read`, `r2Write` and `supabase` fields measure
milliseconds spent in calls started by this request, up to the response.
Concurrent calls to one service count once. Services can overlap and
shared requests can run under a different caller. TMDB includes rate
limiter waits. The separate `catalog_publish` event times the complete
catalog write, including compression. A deferred write can outlive
the request. These events contain no list names, access keys or search text.

## Refreshing public catalogs

A first request can save 100 titles to R2 in the source order. A later
request can reuse that page. If the full catalog is missing, a repeat visit
starts a full sync in the background. With New titles enabled, even the
first partial IMDb read requests this sync. A background creation cannot
overwrite a newer catalog or a deletion marker. Saving or refreshing a list
still requests the complete catalog.

For a public IMDb list or watchlist, the backend checks visibility on
each visit when the cached catalog has expired and the last synchronization
was at most 24 hours ago. If the check succeeds, the backend serves
the saved order and refreshes the catalog in the background. Each instance
handles up to two concurrent refreshes and 16 waiting sources. When the
queue is full, the next visit can try again. A confirmed removal or privacy
change invalidates the cache. A temporary outage preserves the last copy.

When a background refresh changes a paginated catalog, readers can see the
previous version for two more minutes. Stremio sends an offset without a
version token. The shared R2 manifest keeps the same order across instances
during this interval. A manual refresh bypasses the interval.

## First pages for sorted catalogs

When a full synchronization stores a generation of at least 1,000 titles,
the backend also prepares a compressed object under
`watchlists/<listId>/sorted-pages/`. It holds the first 100 films and
series for each supported order, with shared metadata. The generation
determines the shuffle order. The extra object follows the same rotation
as the catalog. No backfill is required.

A first page for a single source can use this object after the access
checks. If it is unavailable, the backend reads the full catalog. Searches,
filters, merged lists, unsupported tie breaks and later pages still use
the normal read path. If the object is missing from R2, the backend can
rebuild it from the full catalog. It limits repairs to one attempt per
generation on each instance while the attempt remains in memory.

On the first global sort of a public IMDb list without a saved catalog,
the backend checks whether the list fits in one or two batches. It saves
the complete result for later sorts. Longer lists need a ranking across
the entire source before the backend can return the first page.

## Scrolling through IMDb lists

After a visitor requests a page with a positive `skip`, the backend can
read one more IMDb batch in the background. This applies to public lists
and watchlists in either direction of list order. It only starts when the
loaded items of the requested type cannot fill the following Stremio page.
The first page, searches, filtered views and manual refreshes do not trigger it.

Each instance allows two active reads and four waiting reads. A subsequent
request on the same instance can reuse a pending read. If the visitor stops
scrolling, the instance may have fetched one unused batch. When the queue
fills or the source cache reaches 75% of either limit, the next request
can still fetch its own data. No cron job or credentials are required.

## TMDB posters and translations

The [poster migration](../supabase/migrations/20261217233000_title_translations_poster_path.sql)
adds a nullable `poster_path` to `title_translations`. It must run before
the new backend starts. An account with TMDB posters and a translated
language gets the poster and text from one response per title. The poster
can change with the language. For older translations, the backend tries
the existing TMDB poster cache. For a known translation with no poster,
the backend can request the neutral poster within the fallback budget.
IMDb supplies the fallback. No backfill is required.

After a save, the backend prepares the first 12 visible titles of each
available catalog and type before the rest of the first page. It then
prepares translations for the remaining titles in batches of up to 100.
Separate poster requests cover only the first page. A successful refresh
also prepares up to 100 newly detected titles per source and visible type.
The first synchronization sets the baseline and does not trigger this extra work.

Each instance limits TMDB requests to 30 per rolling second. Background work
can use at most 20 of those slots. Opening a catalog gives priority to any
shared title that it needs. Once the last caller’s time budget runs out,
pending requests use background capacity. An HTTP 429 pauses requests on
that instance for the retry interval. Instances do not share this limit.
Searches over 200 unique titles read names and timestamps first, then
load descriptions and posters for the result page. A search can request
up to 200 missing translations. The backend reads batches of 200, with at most
four reads per search and 16 concurrent multi-batch reads per instance.
Single-batch lookups bypass this queue.
The backend can serve valid TMDB data between 30 and 60 days old while
it requests a fresh copy. This extension excludes cached misses.

## Optional PostgreSQL connection for frequent calls

The Bun backend uses PostgREST by default. To enable SQL, set
`SUPABASE_SQL_URL` as a sensitive variable on the backend only. Use the
[Supavisor transaction connection](https://supabase.com/docs/guides/database/connecting-to-postgres)
for the same project as `SUPABASE_URL`, with TLS and a server login that can
run the service role functions and access their tables. Keep this value out
of frontend builds and test environments. Before enabling this path, apply
the migration for `letterboxd_report_and_record`.

Each warm instance opens up to five connections. For title IDs it runs
one SQL query of up to 200 IDs and one larger query at a time. It runs
at most two Letterboxd calls for reservations, reports and status. This
leaves room for Stremio access checks in the local pool.
All instances share the database pool. The client disables named prepared
statements. Other operations use
PostgREST. A failed context, gate status or ID lookup retries through
PostgREST. For ten seconds the instance sends only the affected type of read
directly to PostgREST. The SQL timeout is 250 ms for context and gate status,
350 ms for small ID lookups, 5 s for bulk ID lookups and 2 s for gate
reservations and reports. A failed reservation or report
may already have committed, so the backend never replays it. Remove the
variable to use PostgREST for all calls on the next deployment.

## Connection encryption key

Vercel stores `CONNECTION_ENCRYPTION_KEY` as a Sensitive variable, so nobody
can read it back from Vercel. Its only copy outside Vercel is
`apps/backend/.env.production.enc` (SOPS, the same age recipients as
`.env.enc`). The key decrypts every stored OAuth token: if it is lost, every
user must connect Trakt, Simkl and MDBList again. The local
`apps/backend/.env.enc` has a different key, so a local backend cannot read
production Connections.

To use it, for example to test production Connections with a local build:

```bash
sops decrypt apps/backend/.env.production.enc > apps/backend/.env.production
```

When you set or change the key in Vercel, update this file in the same pull
request. Production and Preview use the same value.

## Release v2.0.0

PR #74 contains PR #73 (this workflow and the baseline). Merge #74 only. If
#73 is merged first, #74 still merges with no new merge from `main`.

Before you merge, in Vercel, `stremlist-backend`, Production environment.
The deployment reads these values when the workflow builds it:

- [ ] `CONNECTION_ENCRYPTION_KEY`: 32 random bytes in base64
      (`openssl rand -base64 32`). Required: Connections fail without it.
      Never change it later: it decrypts the stored tokens. Keep a copy in
      `apps/backend/.env.production.enc` (see "Connection encryption key").
- [ ] `TRAKT_CLIENT_ID` (`TRAKT_CLIENT_SECRET` only for a Trakt app created
      before 2026-10-01), `SIMKL_CLIENT_ID`, `SIMKL_CLIENT_SECRET`,
      `MDBLIST_CLIENT_ID`, `MDBLIST_CLIENT_SECRET`.
- [ ] Callback URL `https://api.stremlist.com/oauth/<provider>/callback` is
      registered in the Trakt, Simkl and MDBList apps (`<provider>` is
      `trakt`, `simkl` or `mdblist`).
- [ ] `BACKEND_PUBLIC_URL=https://api.stremlist.com`.
- [ ] `TMDB_READ_ACCESS_TOKEN` (or `TMDB_API_KEY`).
- [ ] `LETTERBOXD_MAX_RPS=40` (the default is 10).
- [ ] `BETTERSTACK_HEARTBEAT_URL_LETTERBOXD`, `_JUSTWATCH`, `_SENSCRITIQUE`,
      and `MONITOR_JUSTWATCH_REF`, `MONITOR_SENSCRITIQUE_REF` (a probe with no
      reference or no heartbeat does not run).

Then:

1. Merge #74. CI puts the `v2.0.0` commit on `main`, then `Supabase deploy`
   releases it. The plan lists 14 migrations and `pg_cron: available`.
2. When the run is green: `https://api.stremlist.com/health` returns
   `"database":"up"`, and an existing `ur…` install still shows its catalogs.
3. In Better Stack, unpause the Letterboxd, JustWatch and SensCritique
   heartbeats.
4. Merge `main` into `staging`, so that staging runs v2.
5. Later, when no v1 deployment uses the database, drop the v1 shape (see
   [After v2.0.0](#after-v200)). Done in
   `20261118193000_drop_v1_compatibility.sql`.

### v1 keeps working during the release

`20261006120000_accounts_providers_connections.sql` renames `users` to
`accounts` and `user_watchlists` to `lists`. The same file creates views named
`users` and `user_watchlists` and the three v1 RPCs (`replace_user_config`,
`request_watchlist_prewarm`, `finish_watchlist_prewarm`) on the new tables. The
v1 backend, and old staging and preview deployments, keep reading and writing
until v2 is promoted.

| Failure point                                   | Result                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Plan: production cannot install `pg_cron`       | Nothing changes. The run stops before `db push`.                                           |
| `20261006110000_enable_pg_cron`                 | Nothing changes. pg_cron is installed first, before any table change.                      |
| `20261006120000_accounts_providers_connections` | The file rolls back. Production keeps the v1 schema.                                       |
| A later migration, or `config push`             | The rename and the v1 views stay. v1 keeps serving. Correct the failed file and run again. |
| Publish, before the backend promotion           | v1 keeps serving on the new schema through the views. Run the workflow again.              |
| Publish, after the backend promotion            | v2 serves `api.stremlist.com`. See [When the workflow fails](#when-the-workflow-fails).    |

Previews of v2 branches that are built before the release fail: the
`accounts` table does not exist in production yet.

### After v2.0.0

[`20261118193000_drop_v1_compatibility.sql`](../supabase/migrations/20261118193000_drop_v1_compatibility.sql)
drops the v1 views and RPCs. It was released when v2 served production and
staging and the production database had no v1 queries. Since then, a rollback
to a v1 deployment does not work.

## Sequence

The workflow starts when `CI` passes on the push to `main`. It does not start
when `CI` fails, so a red `main` never reaches production.

1. **Release commit.** The commit to release is the merge commit, or the
   `chore(release): vX.Y.Z [skip ci]` commit that the CI `version-bump` job
   puts on top of it. That commit changes only the version files and adds the
   release entry to `apps/frontend/src/content/changelog.json`, so the tested
   code is the released code. Any other commit on `main` means a newer merge
   has overtaken this run: the run stops, and the newer run releases both.
2. **Plan** (read-only) and **Build**, in parallel:
   - Plan compares `supabase/migrations` with
     `supabase_migrations.schema_migrations` in production, through the
     Management API in a read-only transaction. It lists the migrations to
     apply in the run summary. It fails when production has a version that has
     no file in the repo, or a version with a different name. Then it runs
     `supabase db push --dry-run` and `supabase config diff`.
   - Build creates a production deployment of `stremlist-backend` and
     `stremlist-frontend` from the GitHub commit, without custom domains, and
     waits until both are ready. Production still serves the old deployments.
3. **Apply.** Checks again that `main` has not moved, plans again, runs
   `supabase db push --include-all`, checks that the production history
   matches the repo, then runs `supabase config push`.
4. **Publish.** Calls `/health` (which reads the database) and
   `/manifest.json` on the new backend deployment, checks again that `main` has
   not moved, promotes the backend to `api.stremlist.com`, then the frontend to
   `stremlist.com`. It checks that each domain serves the new deployment.

One release runs at a time (`concurrency: production-deploy`), and a running
release is never cancelled.

## Why this order

The backend must not run on a schema that does not have its migrations yet.
Vercel's Git integration builds and publishes `main` on its own, with no wait
for the database, so `vercel.json` turns it off for `main`
(`git.deploymentEnabled.main: false`). The workflow creates the deployments
instead, from the same GitHub commit, and publishes them only after the
migrations. This is the Wondday approach (ADR-0018 there), with one change: the
build runs before the migrations, so the old backend serves the new schema for
seconds (smoke test and promotion), not for the whole build.

That short window still exists. Keep each migration compatible with the
backend that is in production: add first, and remove or rename in a later
release when no deployed code uses the old shape (expand, then contract).

`staging` still deploys through the Git integration. Staging and preview
deployments use the production database (Vercel sets the same `SUPABASE_URL`
for every environment): a staging deployment that
needs a migration breaks until `main` releases that migration, and an old
staging deployment can break after a migration that removes or renames
something.

## Writing a migration

- Add a new file `supabase/migrations/<YYYYMMDDHHMMSS>_<name>.sql`. Never change
  a file that production already applied: the change would not run.
- Check it locally: `supabase start` applies every migration on an empty
  database, and the CI E2E job does the same on each pull request.
- A version older than the latest one in production still applies
  (`--include-all`). The plan marks it; check that its order is correct.
- `CREATE EXTENSION` and `cron.schedule` work in a migration: the push
  connects as `postgres`. The plan blocks the release when production cannot
  install an extension that a pending migration creates. Create an extension
  in its own file, before the migrations that change existing tables.
- Each file is applied in one transaction, with its history row. If a file
  fails, the files before it stay applied, nothing of the failed file stays, and
  nothing is published. Production has not applied the failed file, so correct
  that file itself in a new pull request (a new migration after it would not
  help: the next push runs the failed file first). There is no automatic
  rollback.
- `CREATE INDEX CONCURRENTLY`, `VACUUM` and other statements that cannot run in
  a transaction run on their own, outside that transaction. Avoid them in
  migrations. If a file with such a statement fails, part of it can stay
  applied: check the production schema, and make the corrected file safe to run
  again (`IF NOT EXISTS`, `IF EXISTS`).

## Migration history

`supabase/migrations` starts with `20260916000000_production_baseline.sql`, a
dump of the production `public` schema on 2026-11-08. It replaced the 12
earlier migrations, some of which had been applied by hand. The production
history was repaired to match: the 12 old versions are marked reverted, and the
baseline is marked applied, so the deploy never runs it in production. Locally
and in CI, it builds the same schema as production from an empty database.

The baseline leaves out the Letterboxd rate experiments (schemas
`letterboxd_*_2026*` and functions `public.letterboxd_*_rpc`): they were created
by hand and held only experiment data.
`20261207120000_drop_letterboxd_experiments.sql` drops them.

## Configuration

`supabase/config.toml` holds the local settings, and its `[remotes.production]`
block holds the values that differ in production. `supabase config push` merges
that block when it targets the production project. To see what a change would
push, without writing anything:

```bash
supabase config diff --project-ref igbmxubzxjfdbgmawrtr
```

Change production settings in `config.toml`, not in the dashboard. Settings
that `config push` cannot write (the CLI lists them as notes) stay in the
dashboard.

## Secrets

The jobs that use production credentials run in GitHub environments that only
`main` can use (Settings, Environments, deployment branches: `main`).

| Environment     | Secret                  | Use                                                                        |
| --------------- | ----------------------- | -------------------------------------------------------------------------- |
| `supabase-prod` | `SUPABASE_ACCESS_TOKEN` | Management API (read-only plan), `supabase link` and `config push`         |
| `supabase-prod` | `SUPABASE_DB_PASSWORD`  | `supabase db push` through the IPv4 pooler (GitHub runners lack IPv6)      |
| `vercel-prod`   | `VERCEL_TOKEN`          | Create, promote and check deployments in the `lelemathrin's projects` team |

## When the workflow fails

Open the run summary: each job writes what it did.

- **Obsolete deploy:** a newer merge is on `main`. Nothing to do; its run
  releases it.
- **Plan blocked:** the production history has a version the repo does not
  explain. Repair the history (below), then re-run the workflow.
- **Apply failed:** read the SQL error in the job log, then correct the failed
  file (see [Writing a migration](#writing-a-migration)). The migrations before
  it are applied. The old deployments still serve production.
- **Publish failed:** the migrations are applied. What serves production
  depends on the step that failed; the run summary lists the steps that passed.
  - Smoke test of the new backend, or main moved: both old deployments still
    serve production.
  - After the backend promotion (domain check, smoke test on
    `api.stremlist.com`, or frontend promotion): the new backend serves
    `api.stremlist.com`, and the old or new frontend serves `stremlist.com`.

  Check the current deployments in Vercel (Deployments, filter Production)
  before you choose. Then fix the cause and run the workflow again (Actions,
  `Supabase deploy`, Run workflow on `main`). It builds again and publishes the
  head of `main`.

## Repairing the migration history

Do this only when a plan is blocked, and only after you compare the
production schema with the migration. `supabase migration repair` writes only to the history table; it
never runs the migration SQL.

From a checkout of `main`, with the production password in the environment:

```bash
supabase link --project-ref igbmxubzxjfdbgmawrtr
# The schema already has the objects of a migration, but no history row:
supabase migration repair --status applied <version>
# A history row has no file in the repo (after you recover its SQL into Git
# under the same version, or confirm that it was undone):
supabase migration repair --status reverted <version>
```

Never mark a migration as applied when production does not have all its
objects, and never apply a migration by hand: the next deploy applies it.
