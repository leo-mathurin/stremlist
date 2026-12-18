# Public and share-link Letterboxd lists

Stremlist reads full public watchlist and list URLs, for example `https://letterboxd.com/member/watchlist/` and `https://letterboxd.com/member/list/list-name/`. A Letterboxd Connection is not required, and no credentials are stored (ADR 0001). Account Actions and lists visible only to the owner or to friends are not supported.

A member can share a non-public list by setting it to "Anyone with share link" on Letterboxd. Stremlist reads that list through its share URL (`https://letterboxd.com/member/list/list-name/share/<token>/`) or its `boxd.it` short link. A public `boxd.it` short link resolves to its canonical list too.

Stremlist also reads a member's other public pages as Source lists: watched films (`/member/films/`, including a rating filter such as `/member/films/rated/4.0-5.0/` as its own Source list), the diary (`/member/diary/`, a history Source list that keeps each Title once with its most recent watch date), and liked films (`/member/likes/films/`). Stremlist does not read the popular charts: Letterboxd's robots.txt disallows `/*/popular/this/*`, and their grid fragment (`/csi/…`) can answer with a challenge, which would halt every Letterboxd read. A rating filter is stored in Letterboxd's own form of the range (`4.0-5.0` becomes `4-5`), which its pagination links use. All of these are public pages; a private profile is not readable.

This adapter belongs to the multi-provider branch. It does not deploy that branch or migrate the current production database.

## Share links

The share token is a secret. Stremlist encrypts it with the Connection key (`CONNECTION_ENCRYPTION_KEY`, AES-256-GCM) before it becomes part of the stored Source list reference (`share/v1:…`). The configure page shows only "Shared list", never the token, the slug, or a clickable URL, and logs never print the reference. The page cache keys on a SHA-256 of the decrypted path, so two Accounts with the same share link share one cached page.

A `boxd.it` short link is followed once on the backend (in `validateSource`). A link that resolves to a film or a member, not a list or watchlist, is refused.

The link check reads links of at most 500 characters (`SOURCE_LINK_MAX_LENGTH`) and refuses a longer one before any read ("This link is too long"). A stored reference can have 1,000 characters (`SOURCE_REF_MAX_LENGTH`), so every link that passes the check can be previewed and saved: the encrypted reference of the longest share link has about 700 characters. When a share link is revoked (the list leaves "Anyone with share link" or is deleted), Letterboxd answers HTTP 404; Stremlist then clears the Catalog instead of serving the Titles it cached before, the same as a deleted or hidden public list.

## Reads and title IDs

The adapter reads anonymous HTML, with the Stremlist User-Agent and manual redirects. When a member or a list is renamed, Letterboxd answers the old address with HTTP 301 to the new one. The first page of a read follows that redirect once when it leads to the same kind of Source list on letterboxd.com. A link check then stores the new address. A saved List keeps its reference and reads the new address on each refresh. Other redirects are not followed and count as a temporary failure. It requires explicit document closing tags and a positively closed empty grid, or the closed "No films yet" block of an empty watchlist or list, before accepting an empty page. It validates every page and its pagination before recording HTTP success or caching it, follows only the next numbered page of the same collection, deduplicates stable `film:…` IDs and stops at 100 pages. A capped read is incomplete and does not advance detection history. Watchlists use oldest-added order; ranked lists keep their page order.

IMDb resolution first uses exact [Wikidata Letterboxd IDs](https://www.wikidata.org/wiki/Property:P6127), by stable ID and then slug. Missing mappings use the film page's exact IMDb link. No title similarity match is used. Wikidata reads stay grouped in batches of 50; paced film pages are read one at a time. The resolver checks its soft budget between strategy batches. Failed and unattempted lookups stay deferred without a negative cache row. The shared `title_id_map` stores the result. Each backend instance also keeps up to 100,000 resolved IDs across Providers for six hours. A correction in the database can take up to six hours to reach a running instance. The instance reads unresolved IDs from the database on each refresh. Entries without an IMDb ID remain unresolved and are retried by the common resolver.

## Stremio catalog pages

Stremio asks for 100 titles at a time. On a cache miss, a public list in
source order can stop after it has enough distinct movies or series for
the requested offset. A watchlist or diary must read its source pages
before it knows the order. The resolver can still stop early.

Search, filters, merged lists, reverse order and global sorts use the
full catalog. A manual refresh or a save also builds the full catalog.
A page alone never replaces the saved catalog or advances detection
history. A backend instance can keep its public titles for detail
requests for up to one minute.

When a public list returns a complete first page, R2 can serve that page
again until it expires. Stremio requests subsequent pages on demand.

## Shared cache and request coordination

Each backend instance spaces new List refresh reservations by at least
`1000 / LETTERBOXD_MAX_RPS` milliseconds. First pages take the next local
slot before later pages. A background refresh only uses a free slot.
Cancelled and expired waits leave the local queue. Link checks, previews
and reads with an existing ticket go straight to the shared gate. Every
outbound request still needs a grant from PostgreSQL.

Concurrent reads of the same title ID share a lookup. The resolver sorts
large sets of IDs before splitting them into batches of up to 500 over
SQL or 200 over PostgREST. This keeps nearby index entries in the same
batch. The catalog retains the original list order. Each instance runs
one large SQL lookup at a time. A separate slot handles queries of up to
200 IDs so a short list can finish during a large import. A page from a
large list stays in the large lookup queue. If PostgREST
rejects a URL as too long, the resolver halves the batch and retries
from the same ID. A partial index on Letterboxd IDs includes both the
IMDb ID and the retry time. Only confirmed matches stay in memory after
the lookup.

The backend reads previous metadata while resolving IDs. As soon as it
has 250 missing titles, it can send a batch to IMDb. Each process runs
up to five bulk requests and eight single-batch requests in separate
queues. Shorter remaining jobs get priority between batches. The process
keeps up to 50,000 metadata entries for six hours, with an estimated
weight limit of 32 MiB. Concurrent reads can share the same R2 object.
Each caller still checks its own access before serving the catalog.

Parsed public pages live in R2 under `providers/letterboxd/pages-v2/`. They are shared between Accounts and remain fresh for six hours. Ordinary reads can use fresh `pages-v1/` snapshots until a refresh saves a new snapshot or confirms that the list is private or missing. Conditional writes give one worker the page lease. A manual Refresh now waits for an older in-process refresh to settle, then revalidates the pages. It does not join an ordinary cached read or wait for the six-hour expiry. Catalog metadata, stale fallback, sync status and detection history use the existing List pipeline.

The `public.letterboxd_gate` row in Postgres coordinates outbound requests across instances (`supabase/migrations/20261108120000_letterboxd_gate.sql`). R2 allows one write per second per object, which capped the previous R2 gate near 0.5 request/s. The gate is a token bucket with a fair queue in front of it (`public.letterboxd_take_turn`, `supabase/migrations/20261108140000_letterboxd_queue.sql`):

- It refills at the target rate, `LETTERBOXD_MAX_RPS` (default 10 requests/s; production uses 40), and holds one second of tokens. Requests run in parallel.
- There are three priorities. The first page of an interactive read goes first, then the later pages of interactive reads, then background reads. An interactive read is a new List, a link check, a preview, a Catalog with no cache to serve, or a Refresh. A background read refreshes a stale Catalog that Stremio already gets.
- A grant is reserved at most one second ahead. So the first page of a new List never waits behind more than one second of later pages, even when big lists fill the queue.
- A read that must wait gets a ticket: its place in the queue. The read keeps the ticket across retries and across its pages, so a waiting user does not go behind the reads that arrived after them. The queue tells the read when to ask again. A waiter that is due holds its turn against the waiters behind it. A waiter more than 5 s late stops holding the turn of the others, so a closed tab does not block the queue. Its ticket is forgotten 30 s after it was due.
- Each answer estimates when the read will be sent. A read that cannot wait that long raises `LetterboxdBusyError` with the estimate and the ticket. A background read only takes a free token when no waiter is due, and never waits.
- A request reserved more than one second ahead checks the gate again before it is sent, so a slowdown that started meanwhile stops it.
- Storage failure denies new sends.

### Waiting users

The configure page shows the queue state when the estimated wait is 3 s or more. It rounds the estimate to seconds under a minute, then to minutes.

- A link check waits for its first page in the request when the wait is under 3 s. Otherwise it answers at once with the estimate and the ticket, and the Add button shows "In the Letterboxd queue · about 12 s". The page asks again with the ticket when the queue says so.
- A preview does the same, with at most 10 s of waiting in each request. Its pages stay cached, so the next request goes on from the last page read. The preview shows "Letterboxd is busy right now. Your list is in the queue, about 40 s left." with a bar that fills with the time.
- After a save, the background read waits up to 200 s for the Lists of the save. It writes its estimate to `list_read_queue`, and the sync line of a List that waits for its first refresh shows "In the Letterboxd queue · about 2 min".

A Stremio Catalog request waits at most 10 s:

- With a cached Catalog, even a stale one, Stremio gets it at once and the read goes on in the background.
- Without a cache, the request reads for up to 8 s. When a later page would wait longer, the Catalog is served from the pages read so far, like a capped read: it is incomplete and does not count for detection history. Its cache is back-dated, so the next request reads again within 2 minutes and goes on from the cached pages. A background read with the same ticket goes on at once and waits up to 200 s to complete the List.
- When no page is ready after 10 s, or Letterboxd is slowed down after a 429, Stremio gets the card "Your Letterboxd list is on its way" ("Letterboxd is busy right now. Stremlist is reading your list and it will show here in a few minutes.") instead of a server error, and the read goes on in the background.

A read that waits its turn is not a failed refresh: the sync status keeps its last outcome.

A read that gets HTTP 429 waits like the reads after it: it raises `LetterboxdBusyError` with the pause that the 429 starts, max(Retry-After, 60 s). So a link check or a preview shows the queue state with the time left, not "try again".

When Letterboxd answers 404, the configure page and the Stremio card explain it by the kind of Source list: check the username for a watchlist, diary or films page, check the link or use a share link for a list, and ask for a new link when a share link no longer works.

A 429, or more than 20% failed reads over a minute (at least 20 reads), pauses sends for max(Retry-After, 60 s) and halves the rate, never below 0.33 request/s. The rate then climbs by 0.5 request/s per minute. Network errors, unusable collection HTML and timeouts while reading an HTTP 200 body are failed reads. Three slowdowns at the floor rate within 15 minutes halt new outbound reads. So do three refusals within 10 minutes: a 403, a challenge response header or a challenge document. A refusal before the third fails only its own read. Two answers are not refusals: a 403 with Letterboxd's own Forbidden page is a private watchlist, and a `cf-mitigated: challenge` answer for a member film page or a share link page (Letterboxd's Cloudflare challenges these pages by itself) is a failed read. A halted gate lets one probe request through every 30 minutes; a probe that succeeds resumes reads at the floor rate. A failed page never replaces a valid cached page with an empty result.

### Capacity

At 40 requests/s the gate admits 144,000 pages per hour. `stress/letterboxd-gate.ts` (November 2026, fake Letterboxd at 200 ms per page, 28 films per page):

- 1,000 users adding one list each over 9 minutes, at 10 requests/s (about 10 pages/s, through PostgREST on the production project, before the queue): every list read, first page p95 0.9 s, whole list p95 9 s, no queue state. Gate calls took 0.7 ms on average in Postgres and 58 ms p95 seen from the client.
- 5,000 users over 10 minutes (27,450 pages, about 46 pages/s, local Postgres), at 10 requests/s before the queue: the gate held its rate, but the first page took 4 minutes at the median and 13 minutes at p95, and 11% of lists were not finished after 30 minutes.
- The same 5,000 users at 40 requests/s with the queue: every list finished. The first page took 1.2 s at the median, 1.4 s at p95 and 2.8 s at most, so no user saw the queue state or the Stremio card. The whole list took 21 s at the median, 78 s at p95 and 3 minutes at most. The gate admitted at most 52 requests in one second (80 allowed) and 439 in ten seconds (440 allowed). Gate calls took 4 ms at the median and 15 ms at p95 seen from the client, for 108,000 calls. The first estimate of a first page was within 0.5 s of its real wait.

Demand above the rate now waits on the later pages of big lists, not on the first page of each list.

### Request log

For a live page, `letterboxd_take_turn` checks the halt and reserves a slot. A cached first page needs only `letterboxd_gate_status` and consumes no slot.

After the read, the backend calls `letterboxd_report_and_record` in the background. The gate update survives a rejected log entry. When a refusal body is still arriving, the backend calls `letterboxd_report` immediately and `letterboxd_record` separately after waiting up to three seconds for the excerpt.

The log has two tables (`supabase/migrations/20261108130000_letterboxd_request_log.sql`).

- `letterboxd_requests` keeps every failed request in full and 1% of successful ones, with the same fields: outcome, page kind, URL, status, duration, size, `cf-ray`, `cf-mitigated`, `cf-cache-status`, `Retry-After`, `Server`, the gate's rate, the time the request queued, its priority, whether it was a probe, the Vercel region, and the error. A failed request also keeps the first 2 KB of its body. Comparing failures with the sample shows what differs.
- `letterboxd_request_minutes` counts every request per minute and outcome, with duration buckets.
- `letterboxd_request_rates` (one row per minute: failure share, p50 and p95 durations, rate) and `letterboxd_recent_failures` (the latest 200 failures) are ready to query in the Supabase SQL editor.

A `pg_cron` job deletes rows older than 30 days every night, and another deletes `pg_cron`'s own run history after 7 days.

```sql
-- The last hour, minute by minute.
SELECT * FROM letterboxd_request_rates WHERE minute > now() - interval '1 hour' ORDER BY minute DESC;
-- Failures next to the successful sample, by status and Cloudflare verdict.
SELECT outcome, status, cf_mitigated, count(*), round(avg(duration_ms)) AS avg_ms
FROM letterboxd_requests WHERE at > now() - interval '1 day'
GROUP BY 1, 2, 3 ORDER BY 4 DESC;
```

## Operation

`DISABLED_PROVIDERS=letterboxd` is the existing application kill switch. A halt makes Letterboxd unavailable in the same way: the configure page shows it as temporarily unavailable, new Letterboxd links are refused, and Lists keep their last Catalog with a sync note. The instance whose report halts the gate also reports to `BETTERSTACK_HEARTBEAT_URL_LETTERBOXD` (`/fail`) at once, and a successful probe pings it again to resolve the incident. A rate kept below half of `LETTERBOXD_MAX_RPS` for 30 minutes after a slowdown also reports a failure: Letterboxd keeps answering 429, so lower `LETTERBOXD_MAX_RPS`. The climb from the floor rate after a halt does not count: at 40 requests/s it takes about 39 minutes to reach half. `/monitor` probes Letterboxd's official Top 500 list (`users/official/lists/letterboxds-top-500-films`, five pages) on its schedule and reports the same slow state. Apply environment changes through a reviewed deployment. Cached Catalogs remain available through the common fallback.

Inspect the gate after a halt: `halt_reason` is `blocked` for three refusals within 10 minutes and `rate_limited` for repeated 429 responses at the floor rate. Check the cause before resetting it. The automatic probe resumes reads when Letterboxd accepts them again; to resume at once, run the reset statement in the table comment. Keep page and title-ID caches.

The previous lab recorded 32,197 valid pages over 30h23, with no detected 403/429/challenge. A body timeout stopped that campaign early. It did not complete 72 hours or prove a quota for 50k users. Evidence is in the private [lab report](https://github.com/leo-mathurin/stremlist-letterboxd-lab/blob/main/LIVE.md).
