# End-to-end tests

Two suites cover the frontend and addon:

- **Toolkit:** browser journeys with intercepted API responses, plus recorded AI
  actions replayed without credentials in CI. No database is needed.
- **Integration:** real backend, Supabase and S3-compatible storage, with controlled
  Provider fixtures or live IMDb, TheTVDB and hosted Stremio Web. Runs on ports 7301/7302.

## Toolkit

From the repository root:

```sh
bun run test:toolkit:replay

# One-time login, then record changed AI goals locally
bun run --cwd apps/e2e e2e login openai --device
bun run test:toolkit:record
# Or use the workstation's subscription session:
e2e-chatgpt-session bun run test:toolkit:record
```

The toolkit builds the frontend into `.e2e/app` and serves it on
`127.0.0.1:4311`. The Vite dev server sends each module separately, which makes
every page load slower. Requests to `127.0.0.1:4314` are intercepted.
Configuration lives in `e2e.config.ts`, journeys in `toolkit/`,
and shared routes/fixtures in `toolkit/config.fixture.ts`. Interception verifies
UI behavior and requests; Integration verifies handlers and storage.

### Cache rules

- Commit assertion-verified `.e2e/cache/*.json` recordings with the UI/test change;
  never edit recordings by hand. Reports, traces and screenshots stay ignored.
- Renaming tests, changing goals/params, app identity, URL or ports, or upgrading
  the pinned `e2e` / `@e2e-dev/web` versions requires new recordings. Changed
  accessible names can make an existing recording stale too.
- Run recording twice to verify the second pass makes zero model calls, then
  run `bun run test:toolkit:replay`. CI uses this same strict, read-only replay
  and refuses model calls, new recordings and stale/missing cache entries.
- `bun run --cwd apps/e2e test:toolkit:check` checks the last report and recordings;
  add `--prune` to run a fresh full replay and delete orphaned entries only if every test passes.
- AI goals use unique accessible names. Configure-page goals call
  `fitConfigurePage` to avoid duplicate Save controls. Toast checks use
  `holdToasts`; a fake timer in the page stops only the timer that closes a
  toast, and the test fails when a toast shows, changes to a result, or starts
  its timer again (after the pointer leaves the toaster, a press ends or the page
  becomes visible) without its own held close timer.

## Running locally

e2e integration requires Docker, the Supabase CLI and these disposable services:

```sh
supabase start -x gotrue,realtime,storage-api,imgproxy,studio,edge-runtime,logflare,vector,supavisor,mailpit,postgres-meta

docker run --rm -d --name stremlist-e2e-r2 \
  -p 127.0.0.1:7431:9000 \
  -e RUSTFS_ACCESS_KEY=stremlist-e2e \
  -e RUSTFS_SECRET_KEY=stremlist-e2e-secret \
  rustfs/rustfs:1.0.1 /data

bun run test:e2e
bun run --filter @stremlist/e2e test:e2e --tag local
bun run --filter @stremlist/e2e test:e2e --tag live-tvdb
bun run --filter @stremlist/e2e test:e2e --tag live-smoke
bun run --filter @stremlist/e2e test:e2e --tag live-regression
```

The `live-tvdb` test needs `TVDB_LIVE_API_KEY`. For manual runs and pull
requests from this repository, a separate CI job runs the backend and E2E
poster tests with the repository secret. A TheTVDB outage does not block a
merge. Forks and Dependabot skip this step. Local runs skip the live test
when the key is absent.

Tests delete fixture Legacy alias Accounts and Accounts created since the run
started, their R2 caches/Connection objects and dependent database rows. Use a
separate disposable stack, never a shared development database. Non-loopback
Supabase URLs are rejected unless explicitly enabled below.

## CI shards

CI splits the integration files into five shards with
`bun integration-shards.ts <index>/5`. It balances them by the seconds each file
takes, because `e2e run --shard` cuts by test count and a Stremio Web test takes
100 times longer than an API test. Each file always runs in exactly one shard. A
new file counts as 20 s until you add its time to `FILE_SECONDS`.

The `E2E integration` job passes only when every shard passes. It is the required
check of `main`, so you can change the number of shards in `ci.yml` alone.

## Environment

| Variable                                                       | Purpose                                                          |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| `E2E_SUPABASE_URL` / `E2E_SUPABASE_SERVICE_ROLE_KEY`           | Override local database                                          |
| `E2E_R2_ENDPOINT` / `E2E_R2_BUCKET`                            | Override disposable S3 store                                     |
| `E2E_R2_ACCESS_KEY_ID` / `E2E_R2_SECRET_ACCESS_KEY`            | Local S3 credentials                                             |
| `E2E_ALLOW_REMOTE_DATABASE=I_UNDERSTAND_THIS_WIPES_DATA`       | Allow an isolated remote test database; cleanup deletes Accounts |
| `E2E_IMDB_USER_ID` / `E2E_IMDB_USER_ID_2` / `E2E_IMDB_LIST_ID` | Public live fixtures                                             |
| `E2E_PRIVATE_IMDB_USER_ID` / `E2E_PRIVATE_IMDB_LIST_ID`        | Private fixtures (the list ID enables the private-list case)     |

`integration.config.ts` defines the integration runner; `test/` contains coverage and assertions.
Provider specs use real adapters with fixture transports and reject unknown
outbound destinations. Live projects depend on IMDb and web.stremio.com. Actual
newsletter delivery, authenticated RPDB delivery, playback and desktop protocol
handling require separate manual verification.

## Activity load test

Reserve and start the disposable stack from `verify-stremlist` first. The test refuses a nonempty database.

```sh
bun --no-env-file run --cwd apps/e2e stress:activity 6000 /tmp/activity-stress.json
```

It uses real HTTP handlers, Postgres, S3, leases and provider adapters, with 64 concurrent user workers. Accounts start with test Connections, permission and a watched baseline, so this does not measure enrollment or OAuth. Only external HTTP transports are intercepted. The run sends duplicate library additions and start/pause/stop events, checks native watched delivery, overlaps cron requests, tests provider failure and retry, and stops sharing for every account. It checks for duplicate or lost work and removes its accounts and private test bucket. The JSON report contains phase latencies and queue counts. Simkl keeps the production limiter; the run verifies its pending backlog and then cancels it through opt-out. This is a local load result, not a production capacity figure.
