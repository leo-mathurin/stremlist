# Provider outages

When a Provider is down, the configure page shows one banner that names every
Provider with an outage. Each affected row in the Providers list says "Having
problems". When the outage ends, the banner goes away and a short note says
that the Provider works again. Lists keep their last Catalog in Stremio during
the outage, as for any failed read.

## How an outage is found

The external scheduler calls `GET /monitor` (with `CRON_SECRET`). Each call
probes every Provider that Stremlist can check:

| Provider     | Probe                                                           | Needs               |
| ------------ | --------------------------------------------------------------- | ------------------- |
| IMDb         | Reads `MONITOR_IMDB_USER_ID`                                    | The reference       |
| Trakt        | Reads the Trending chart, or `MONITOR_TRAKT_REF`                | `TRAKT_CLIENT_ID`   |
| Simkl        | `GET /search/id` on the Simkl API                               | `SIMKL_CLIENT_ID`   |
| MDBList      | `GET /lists/top` on the MDBList API; any answer below 500 is up | `MDBLIST_CLIENT_ID` |
| Bingers      | `GET /v1/me` on the Bingers API, unsigned; a 401 is up          | `BINGERS_CLIENT_ID` |
| JustWatch    | Reads `MONITOR_JUSTWATCH_REF`                                   | The reference       |
| SensCritique | Reads `MONITOR_SENSCRITIQUE_REF`                                | The reference       |
| Letterboxd   | Reads the official Top 500 list, or `MONITOR_LETTERBOXD_REF`    | Nothing             |

`/monitor` also reads the official status pages of four Providers, for the
part that Stremlist reads:

| Provider     | Status page                            | Components         |
| ------------ | -------------------------------------- | ------------------ |
| Trakt        | `status.trakt.tv` (UptimeRobot)        | The "API" group    |
| Simkl        | `status.simkl.com` (UptimeRobot)       | `API.simkl.com`    |
| MDBList      | `status.mdblist.com` (Better Stack)    | `api.mdblist.com`  |
| SensCritique | `senscritique.instatus.com` (Instatus) | `senscritique.com` |

Letterboxd, IMDb and JustWatch publish none. When a page says a component is
down, the outage starts at once and lasts while the page says so, even when
Stremlist's own probe works. A degraded component is not an outage. A page
that does not answer or whose format changed gives no signal. The UptimeRobot
endpoint (`/api/getMonitorList/<page>`) is the one the page itself loads, not
a documented API, so it can change. A status page never fails `/monitor` or a
heartbeat. SensCritique's page is read on its Instatus domain:
`status.senscritique.com` answers HTTP 403 with a Vercel bot challenge.

A Better Stack heartbeat (`BETTERSTACK_HEARTBEAT_URL_<PROVIDER>`) is optional.
The list checks below send the pings. A timeout, network failure or server
error on a probe needs a second failed check for the same Provider before
the heartbeat reports it. Only the previous list check within one hour
can confirm a failure. A successful check or a connection reset breaks
the sequence before confirmation. Once a probe has confirmed a failure,
only a successful probe clears it. Other probe errors, such as a missing
reference, alert at once.

A failed probe makes `/monitor` answer HTTP 502 only when that Provider has no
Better Stack heartbeat configured and is not turned off or halted
(`unavailable: true` in its result). When a heartbeat is configured, `/monitor`
still reports `ok: false` in the JSON body while the heartbeat handles alerting
with its two-run confirmation, avoiding duplicate alerts.

Only some failures count toward an outage: a server error (5xx or an upstream
GraphQL server error), a timeout, or a network failure, also when an adapter
wraps it in an "unavailable" error. These do not count, so they never show a
banner:

- a rate limit (429) or a busy Letterboxd queue,
- a private or missing monitor list,
- a refused Connection or a Provider app that is not configured,
- an answer that Stremlist cannot read, or a bug in Stremlist,
- an "unavailable" error with no Provider failure behind it, such as an
  unreadable Letterboxd gate or cache,
- a Provider that is unavailable (kill switch or Letterboxd halt). Its row
  already says "Temporarily unavailable".

The table `provider_outages` (migration `20261116120000_provider_outages.sql`)
keeps one row per Provider. Two failed probes in a row start an outage, or one
"down" from the status page. The next successful probe ends it, or the status
page saying "up" when no probe decides. A failure that does not count changes
nothing.

`GET /providers` gives `outageSince` for each Provider. It is null when the
Provider has no outage, when it is unavailable, when the last counted probe is
more than one hour old (the monitor stopped), or when the table cannot be read.
The configure page asks again every 2 minutes while it is visible. A failed
request keeps the last answer. The Vercel CDN keeps a complete answer for one
minute, so a change can show up one minute later. It never keeps an answer
made while the outages or the Letterboxd gate could not be read.

## List checks

A probe reads one Source list per Provider. It does not find a failure of
one list type, such as Trakt ratings or IMDb charts, and it does not find a
read that gives no error but too few Titles. The list checks find these
failures. They alert in Better Stack and name the list type. They never
change the outage state or the banner: only the probe does that.

A list type is one IMDb chart, one fixed Source list (`trakt:me/history`,
`trakt:trending`) or one stored reference form with its variable parts in
braces (`trakt:users/{user}/watchlist`). `listTypeOf` in
`packages/shared/src/providers.ts` gives the list type of a reference.

At most once in 10 minutes, one `/monitor` call starts the list checks after
its answer. The table `monitor_runs` (migration
`20261117120000_monitor_runs.sql`) gives this run to one call only, because
Better Stack calls from 4 regions and serverless instances share no memory.
The other calls only probe. A run does these steps:

1. It reads one **canary** for each list type
   (`apps/backend/src/services/monitor/canaries.ts`). A canary reads a Source
   list through the Provider adapter, without the cache, and fails when the
   read fails or gives fewer entries than its minimum. For the four public
   Trakt calendars, a low count triggers a comparison with two 15-day reads
   of the same 30 days. The sets of Trakt title IDs must match after removing
   duplicates at the boundary. An empty 30-day calendar or a mismatch must
   occur twice in succession to alert. For MDBList official charts, a non-empty
   low count checks `/lists/official/{slug}` metadata and passes when the read
   matches at least 80% of the item count MDBList itself reports. Public types read a
   built-in reference. Types that need a Connection read through the
   Connections of the monitor Account (`MONITOR_ACCOUNT_ID`). Types with
   variable parts that have no built-in reference are read only when
   `MONITOR_CANARY_REFS` gives one. A type that cannot be read is "not
   covered", which is never a failure. The MDBList canaries are read at most
   once an hour (row `list-checks:mdblist` of `monitor_runs`), because the
   monitor Account uses its owner's MDBList quota of 1,000 requests a day.
   Between two reads, a run keeps the last MDBList results, so the heartbeat
   stays failed or healthy until the next read.
2. It reads `list_sync_status`. A list type alarms when at least 3 and at least
   10% of its Source lists fail as "unavailable" (or at least 2 that are half
   or more of that type), and those failures hit at least 3 and at least 10% of
   its Accounts (or at least 2 that are half or more of the Accounts using that
   type). A public Source list in
   several Lists counts once. A successful read of a public Source list
   clears earlier failures of that source across Accounts.
   Only failures from the last hour count, so
   separate incidents hours apart do not add up. The totals include all
   Source lists and Accounts refreshed in the last 24 hours. Private or
   missing lists and lost Connections never alarm. If the check cannot
   read sync statuses, it sends only known failures. It cannot confirm
   recovery until it can read the statuses again.
3. It sends one ping per heartbeat URL. The ping fails when the probe, a
   canary or the alarm of one of its Providers failed. The body has one line
   per failure, for example
   `imdb:ls/list (ls055592025): 12 entries, expected at least 80`. A canary
   that fails for a timeout, a server error or a network failure fails the
   ping only when its previous read failed too (the run before, or the read
   an hour before for MDBList). A gap of more than an hour between runs
   resets the failure history. Until confirmation, the result is `pending`.
   Several Providers can use the same URL, with or without a final slash.
   A URL whose Providers nothing read gets
   no ping, so Better Stack alerts when the checks stop. A read that lost
   its connection to a reset (`ECONNRESET`), also behind an adapter error,
   is neither a failure nor a success: when every read of a Provider gets
   a reset and nothing else on its URL failed, the URL gets no ping.

The answer of `/monitor` gives `listChecks.started` and `listChecks.last`:
the last run, with each canary result (`ok`, `failed`, `skipped` or
`not_covered` with its reason), the alarms and the failures per Provider.
`failedProbes` lists the Providers whose probes failed, including those
awaiting confirmation. `confirmedProbes` keeps confirmed failures across
connection resets. Each entry in `heartbeats` gives the Providers that
share the ping, whether it reported a failure (`failed`), and the HTTP status
Better Stack returned (`httpStatus`, null if no response arrived). The
summary never stores heartbeat URLs.

A unit test (`monitor-canaries.test.ts`) fails when a list type has no
canary and no written reason for none. When you add a list type, add its
entry to `CANARIES`.

Canaries read through these references by default:

| List type                                                                                      | Source list                                      |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `imdb:chart/*`                                                                                 | The chart                                        |
| `imdb:ls/list`                                                                                 | `ls055592025`                                    |
| `imdb:ur/watchlist`                                                                            | `ur195879360`                                    |
| `imdb:ur/ratings`                                                                              | `ur102185135/ratings`                            |
| `trakt:` charts (`trending`, `boxoffice`…)                                                     | The chart (needs `TRAKT_CLIENT_ID`)              |
| `justwatch:{list}`                                                                             | `tl-tu-12653`                                    |
| `senscritique:users/{user}/wishes`                                                             | `users/Sergent_Pepper/wishes`                    |
| `senscritique:lists/{id}`                                                                      | `lists/369869`                                   |
| `senscritique:users/{user}/done`, `rated`, `recommend`, `liked`                                | `users/Plume231/…`                               |
| `senscritique:users/{user}/current`                                                            | `users/kYrios/current`                           |
| `senscritique:users/{user}/done/{year}`                                                        | `users/Sergent_Pepper/done/2024`                 |
| `senscritique:` charts and `polls/{id}`                                                        | The chart, `polls/3996052`                       |
| `simkl:trending/*`, `simkl:dvd/releases`                                                       | The chart (Simkl's CDN)                          |
| `simkl:trending/{type}/genre/{slug}`                                                           | `trending/movies/genre/horror`                   |
| `letterboxd:users/{user}/lists/{slug}`                                                         | `users/official/lists/letterboxds-top-500-films` |
| `trakt:me/*`, `simkl:me/*`, `mdblist:me/*`, `mdblist:official/*`, `mdblist:recommended/rising` | The monitor Account's Connection                 |
| `bingers:me/library`, `bingers:me/watchlist`, `bingers:me/charts/trending/movie`               | The monitor Account's Connection (paid plan)     |

The other types with variable parts (Trakt user lists, smart lists, MDBList
lists, Letterboxd member pages) need an entry in `MONITOR_CANARY_REFS`. Pick
a Source list that does not change much, and set its minimum to about 80% of
its size: `letterboxd:users/alice/diary=40`. For Trakt, pick small public
Source lists: Trakt public reads share an app quota of 500 requests in 5
minutes, and a user's history or collection can cost about 20. Trakt gives a
read without a token only the first 25 items of a user's watchlist,
favorites, ratings, history and collection. When it cuts a canary, the canary
reads the list again through the monitor Account's Trakt Connection, as the
catalog does for a user with a Connection. Without that Connection, the type
is "not covered".

The monitor Account is a normal Account. Connect it to Trakt, Simkl and
MDBList on the configure page, and keep Titles in each Source list that a
canary reads: an empty watchlist fails its canary.

### Production setup

Production uses this setup since 2026-11-17 (v2.8.0):

- **Heartbeats:** IMDb, Letterboxd, JustWatch and SensCritique each have
  their own heartbeat. Trakt, Simkl, MDBList and Bingers share one
  heartbeat, "Stremlist Trakt, Simkl, MDBList, Bingers probe", because the
  free Better Stack plan has 10 monitors and heartbeats in total. Bingers
  joined it on 2026-11-30. When `BACKEND_PUBLIC_URL` is
  `https://api.stremlist.com`, the four Providers use
  `BETTERSTACK_HEARTBEAT_URL_TRAKT` if set. This keeps them on one heartbeat
  even if their individual URLs differ. Other installations can configure
  separate URLs for each Provider.
- **Monitor Account:** `MONITOR_ACCOUNT_ID` names an Account that is
  connected to the owner's Trakt, Simkl, MDBList and Bingers accounts. It
  has no Lists, no Stremio connection and no Actions, so it never writes to
  a Provider. Do not delete it, and do not disconnect its Connections.
- **Bingers account:** the Bingers canaries read `me/library` and
  `me/watchlist` with a minimum of 1, so keep at least one Title on the
  owner's Bingers watchlist. The account needs the Legend or Icon plan: when
  the plan ends, every Bingers canary fails.
- **Empty Source lists:** some lists of the owner's accounts are empty. In
  `MONITOR_CANARY_REFS`, their types have a minimum of 0, so their canaries
  alert only when the read fails. When such a list gets Titles, set its
  minimum back to about 80% of its size.
- **Trakt public users:** `MONITOR_CANARY_REFS` reads the watchlist,
  favorites, ratings and history of one public Trakt profile. Its history
  has more than 100 Titles, so a read that stops after the first page fails
  the canary. Public collections are not covered: one read costs about 44
  calls of the app quota.

## Operations

- Check the home page at `https://stremlist.com/`, the database at
  `https://api.stremlist.com/health`, and the addon at
  `https://api.stremlist.com/manifest.json`. Check for `com.stremlist` in
  the manifest. The frontend can serve an HTML error page with HTTP 200.
- The Watch tracking cron has a separate heartbeat. An expired Stremio
  session or a Connection that needs renewal does not count toward the
  service failure thresholds. The cron still schedules retries. An OAuth
  refresh that returns `invalid_grant` with HTTP 400 or 401 requires renewal.
  A token service outage still counts toward the failure threshold.

- Call `/monitor` at least every 15 minutes, so that two failed probes come
  well within the one-hour limit. An outage then shows after two calls.
- Set the heartbeat period to more than 20 minutes. The list checks ping
  every 10 to 20 minutes, from the first call after the 10 minutes.
- Nothing else needs to change for the release: probes for Trakt, Simkl and
  MDBList use the client IDs that production already has.
- To see the state, read `provider_outages` in the Supabase dashboard
  (read-only). Do not edit it by hand: the next probe sets it again.

## Provider contracts

Set `MONITOR_CONTRACTS=1` on the production backend. The list checks also
read a fixed Trakt list through page two and check the IMDb and TMDB IDs
of _The Last Laugh_ (1924). They resolve the poster of _The Shawshank
Redemption_ through TMDB and check the image bytes from the CDN.
These checks bypass the catalog cache. Two consecutive failures trigger
the existing Trakt or IMDb heartbeat respectively. The check name identifies
the service. Check whether the reference list changed before treating a
failure as an API change.

History checks use dedicated accounts. Keep The Matrix watched and rated
8/10 (Stremio checks watch status only), all five episodes of Chernobyl
watched, and only the first episode of Band of Brothers watched. The filter
must hide the first two titles and keep the last one visible. The tests
replay reduced responses, including Stremio's recorded episode bitfields.

Set `CONTRACT_TRAKT_ACCOUNT_ID` and `CONTRACT_SIMKL_ACCOUNT_ID` to the
Stremlist account IDs with the dedicated OAuth connections. Normal token
renewal still applies. Store `CONTRACT_STREMIO_AUTH_KEY` and
`CONTRACT_MDBLIST_API_KEY` as production secrets. The checks read the
providers directly and never mark or rate titles. Stremio shares the Trakt
heartbeat. MDBList follows the existing hourly schedule.

GitHub Actions runs **Provider contracts** at 06:17 UTC each day. To rerun
it, select the default branch in the Actions tab. Set the same random
`PROVIDER_CONTRACTS_KEY` in GitHub Actions and on the production backend.
It grants access only to `GET /monitor/contracts`. The workflow fails on
the first incomplete run. It does not update Better Stack or change the
two-failure threshold.
