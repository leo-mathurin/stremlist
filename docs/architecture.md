# Architecture

Vocabulary lives in [CONTEXT.md](../CONTEXT.md). The decision IDs below preserve
the `ADR 0001`–`ADR 0008` references in source comments.

## ADR 0001: Private Account IDs

Generated `sl_…` Account IDs make the Addon URL the sole credential without
coupling identity to a Provider. Guessable `ur…` Legacy aliases read public Lists
only. Anyone who knows a `ur…` ID can do what its configure page does, so
nothing done through the alias may lock, take over or deny service to the
legacy install. Upgrading creates a new private Account from the setup that the
legacy configure page shows, unsaved edits included, exactly like a first save.
The legacy Account is not changed or marked: the old install keeps serving and
stays editable, and its page never reveals the private Addon URL. Only the tab
that made the copy stops editing the old install, because the user moves to the
new one. A stranger who makes a copy gets only what the legacy page already
shows. Account writes are transactional.

OAuth authorizations belong to the browser that started them. The start
answers a random browser key, which the configure page keeps in session
storage; the backend stores only its hash. The registered callback completes
nothing: it hands the Provider's answer to the configure page in the URL
fragment, and the page completes it with its key. A consent link that someone
sends to another person therefore links nothing (OAuth login CSRF). A new
setup starts an authorization without an Account and gets its Account, with
the setup it had, only when the connection succeeds.

## ADR 0002: IMDb Title IDs

Every adapter resolves entries to `tt…` IDs for compatibility with Stremio's
metadata, stream and subtitle addons. Unresolved entries are hidden and retried
on later refreshes, never cached as permanent failures. The shared pipeline in
`apps/backend/src/services/lists.ts` resolves IDs, enriches metadata and caches
Catalogs, so Providers share the same Title identity.

## ADR 0003: Actions open a page

Stream entries use `externalUrl` to an Action page with an explicit, repeatable
intent. Playing a confirmation clip would alter Stremio's watched state,
scrobbling, Continue Watching and last-used stream. Actions are off by default;
stream responses are uncached. LG/Samsung clients cannot open these URLs.

## ADR 0004: Previews leave saved Catalogs untouched

Previews read Providers through the shared pipeline without writing Catalog
caches or sync statuses. They may populate the shared Title ID map. In-memory
reads last five minutes (30 seconds if entries remain unchecked); private reads
are isolated by Account and a hash of the access token. Changing the token,
including during a routine refresh, changes that scope. Preview shuffle can
differ from the saved Catalog.

## ADR 0005: Sync status is per Source list

`list_sync_status` records success/failure and the start of each failure run in
one RPC per shared refresh; a status-write failure never fails the Catalog.
The UI polls only while a saved List waits for its first refresh. A merged List
shows a Source list's problem, otherwise its oldest success. Disconnect removes
the affected statuses transactionally. Refused Connection tokens mark
`needs_renewal_since`; working authorization, refresh or private reads clear it.

## ADR 0006: Merged Lists cache each Source list

Each Source list keeps its own cache and freshness; reads merge by IMDb ID in
memory, retaining Simkl attribution. One failed or disconnected Source list
does not hide the others. A single-source List keeps its List ID as cache key.
Merged Lists allow date-added sorting only when every Source list supplies dates;
`sourceHasAddedDates` must match adapters. Shared rules enforce five Source lists
per List, 20 per Account and no duplicate Source list in an Account. Saves remove
unused caches and stale clients cannot silently overwrite merged Sources.

## ADR 0007: Detections compare complete Synchronizations

Only successful reads that reach the last page are compared. The first is a
Baseline, never a wave of new Titles. Entry keys use the Provider's stable
`resolutionKey`, else IMDb ID, else normalized title/year. Unresolved entries
participate and retain their Detection date when resolved. Returning entries
retain their first Detection; Baseline Titles never become new through another
entry key. History belongs to Account and Source list, surviving List removal.
Private history belongs to the Connection's Provider user and creation time;
disconnect or switching users invalidates it. "New titles" deduplicates Titles
across current Sources by earliest Detection and reads cached metadata only.
Detections are recorded even when the Catalog is disabled.

## ADR 0008: Detection history lives in R2

One JSON object per Account/Source list avoids millions of Postgres entry rows
that exceeded the database storage budget. ETag-conditional writes retry on
conflicts; reads older than the recorded synchronization are refused. Every
complete read advances the stored timestamp, even when its entries are unchanged,
so a slower earlier read cannot record titles that the newer read no longer saw.
Active Sources survive the bucket's 30-day lifecycle. Expired histories start a
new Baseline. Removed entries are forgotten after
180 days. Private objects live under `connections/<account>/<provider>/history/`;
other histories use `history/<account>/`. Disconnect and Account deletion clean
up the relevant R2 prefixes.

## Account context reuse

Each instance keeps the context of an Account (settings, Lists, Connections) in
memory. `/catalog` and `/meta` may reuse it for 1.5 s, counted from the start of
its database read. A public Account without an RPDB key gets 15 s on `/meta`.
`/manifest.json` and `/stream` always ask Postgres. The instance that saves a
change drops its context at once, so only another instance can answer with old
settings, private Lists included, and for 1.5 s at most.

Nothing may outlast that time. A reused context of a private Account can only
answer from a fresh cached Catalog. Before an IMDb visibility check, a Provider
read, a background refresh or a cache write, the request validates the context
again and starts over once if it changed. "New titles" and hidden watched titles
always use a validated context, and the CDN never stores an answer from a reused
private context.

## Provider constraints

Adapters live in `apps/backend/src/providers/`. Prefer anonymous public reads;
use encrypted OAuth Connections for private Sources and Actions. Refresh leases
serialize rotating tokens, and refreshes retain the original redirect URI.
Saved private Catalog caches belong to a stable authorization version: token
refresh preserves it, while reconnect or disconnect invalidates cached data
from the old grant. Adapter state kept between reads, such as the Simkl
library and list snapshots, is bound to the same version
(`ConnectionAccess.authorization`), never to the Provider username, which can
be missing.
`DISABLED_PROVIDERS` blocks all outbound access to those Providers, including ID
lookups and Actions, while Lists continue serving their last cached Catalog.

| Provider     | Read path and constraints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IMDb         | Anonymous unofficial GraphQL; public watchlists, lists, ratings and charts; no Actions. Ratings come from a title search that stops at the newest 10,000.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Trakt        | Official API; client ID for public Sources, OAuth/PKCE for private Sources and Actions. Public reads fall back to client ID when a Connection fails. Since 2026-12-10, Trakt gives a read without a token only the first 25 items of a user's watchlist, favorites, ratings, history, watched and collection (`X-Visitor-Depth`): that read is incomplete, and an Account with a Trakt Connection reads the list again with its token. OAuth uses `auth.trakt.tv`. Free accounts have one community-app authorization slot. Up Next lists series, not episodes. Continue Watching (`/sync/playback`) shows paused movies and the shows of paused episodes. Calendars cover the next 30 days, one entry per show. Liked and collaboration lists read at their owner's profile through the Connection.                                                                                                                                              |
| Simkl        | OAuth V2/PKCE; check `/sync/activities` before reading unchanged libraries. Custom lists require PRO/VIP. Retain "More on Simkl" attribution on Catalog items. Trending (today, week, month, by genre) and DVD charts read Simkl's CDN files (`data.simkl.in`) with no Connection or user quota; their titles name Simkl, and adult genres are refused. Airing Soon joins the library with the CDN airing calendar. Continue Watching reads `/sync/playback` only when `/sync/activities` moved, or once a day.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| MDBList      | OAuth using the connected user's quota; reads its own lists/imports, liked lists, ratings, history, collection, Up Next, recommendations and official charts; never acts as another Provider's proxy. Only the `rising` recommendations are open to a free account: other sections answer 403 and show `premium_only`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| JustWatch    | Anonymous unofficial GraphQL for shared/editorial lists; no main Watchlist or Actions. Missing IDs use exact lookups/TMDB, without fuzzy title-only matches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| SensCritique | Anonymous unofficial GraphQL; resolve through Wikidata, JustWatch, then TMDB only with director/runtime agreement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Letterboxd   | Anonymous public HTML watchlists and lists; shared six-hour page cache and global request coordination in R2. Exact Wikidata or film-page IMDb links resolve entries. No private Connection or Actions. See [Letterboxd operations](letterboxd.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Bingers      | OAuth 2.1/PKCE as a public client: the client ID is the URL of the client metadata document that the backend serves (`/oauth/bingers/client.json`); every token is bound to `resource=https://api.bingers.app/v1`. Reads only the connected user's own data: one paged library read (Watchlist, Watch Next, Watching, Upcoming, Watch Later, Stopped, Completed Shows, Watched Movies, History and Library are filters of it), favorites, custom lists, and the trending, popular and anticipated charts. Library rows have no external IDs, so `/titles` looks up 100 a call; the instance keeps IDs, never Bingers metadata. 60 requests a minute and 1,000 an hour per user (Stremlist uses 50 and 900). The API needs a Legend or Icon plan: other accounts get `premium_only`. Watchlist (follow; unfollow only when nothing was watched) and watched Actions; no ratings, because Bingers rates episodes and movies only and has no unrate. |

See [Plex list access](adr/0004-plex-list-access.md) for the Connection, supported sources and upstream risks.
