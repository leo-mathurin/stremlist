# The Vercel CDN caches only public Stremio answers

Decision on 2026-12-26. The backend lets the Vercel CDN keep an answer on two routes only, `/catalog` and `/meta`, for a short time, and only when the answer holds nothing private. No other backend route gets a CDN header unless a measurement in production shows a gain worth the delay. We tried this cache three times: it broke Stremio once, saved little the second time, and was refused the third time.

The rules in the code:

- Send `Vercel-CDN-Cache-Control`, never `s-maxage` in `Cache-Control`. On these two routes, clients always get `Cache-Control: no-store`.
- `/catalog`: 30 s, then 60 s more while the CDN refreshes. Only for a public context (`isPublicContext`), with no hidden watched titles, no RPDB key and no expired list.
- `/meta`: 1 hour for the constant empty answer of a series. Otherwise 60 s, then 300 s more while the CDN refreshes, for a public context with no RPDB key, or for an Account that keeps Stremio's own metadata language.
- Never set the header on an error, an information card, a "New titles" catalog, or a `/meta` answer made while a cache read failed. The CDN would repeat it to everyone who asks for that URL.

## What we tried

- **`Cache-Control: s-maxage=300, stale-while-revalidate=600` on `/catalog` and `/meta`** (2026-03-19). Removed the next day in [#25](https://github.com/leo-mathurin/stremlist/pull/25): Stremio showed "Serialization error: expected value at line 1 column 1" and streams disappeared. The revert blamed empty or 304 answers from the CDN. No reproduction was recorded, so the exact cause is not proven.
- **`Vercel-CDN-Cache-Control` with `no-store` for clients, on public answers** (2026-12-20, [#182](https://github.com/leo-mathurin/stremlist/pull/182)). Kept. Measured on 2026-12-22, it saves about 5% of the calls and did not lower the backend bill. Since [#187](https://github.com/leo-mathurin/stremlist/pull/187), the CDN never keeps an expired list, so it does not delay the refreshed one.
- **The same header on `/providers` (60 s) and `/stats` (5 minutes)** (2026-12-25, [#218](https://github.com/leo-mathurin/stremlist/pull/218)). Closed without a merge. The estimate was at most 3% fewer database requests, with no gain expected on the Vercel bill. In exchange, a Provider outage or a Letterboxd halt could show or clear up to 60 s late on the configure page, with two more cache rules to maintain.

## Consequences

- To cut cost or latency, look first at the work behind a request (database reads, waits for a Provider), not at a longer CDN time. Most Stremio URLs are specific to one Account, so few requests share an answer.
- A new CDN header needs the current number of calls, an estimate that counts several CDN regions, and a measurement after the release. Remove it if the gain does not show.
