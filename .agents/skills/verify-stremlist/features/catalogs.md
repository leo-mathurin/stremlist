# Catalogs and installation

An Account previews Titles before saving and installs an Addon URL so Stremio can read its Catalogs and metadata.

## Sub-features

- `catalogs.preview` previews new or saved Lists, sort settings, genres, and Unresolved entries without changing saved Catalogs.
- `catalogs.new` adds the built-in New titles List, previews its detection and release orders, applies filters, and saves its position and settings. Accounts that enabled the old checkbox open with the List already added.
- `catalogs.api` serves manifest, Catalog, pagination, and metadata responses for private URLs and Legacy aliases.
- `catalogs.install` copies the Addon URL, handles clipboard denial, and opens Stremio Web installation.
- `catalogs.providers` serves the manifest, Catalogs, meta, and streams of a List of every Provider, and renders them in Stremio Web.
- `catalogs.watched` hides watched movies and caught-up shows per List. An unavailable or disconnected Stremio library leaves Titles visible.
- `catalogs.posters` saves the Poster source (IMDb, TMDB, TheTVDB, or RPDB with its key) and applies it to previews, Catalogs, meta and New titles. The RPDB key field shows for RPDB only, and the key stays saved under another source. A missing TMDB or TheTVDB poster, a failure of either, or RPDB without a key keeps the IMDb poster. Example posters open on request, in one row that scrolls sideways at any width.
- `catalogs.names` saves the Account choice "Start catalog names with Stremlist" (on by default) and names the manifest Catalogs with or without the prefix. Turning it off asks for a reinstall. `toolkit/ui.e2e.ts` checks the saved body and the reinstall notice; `test/configuration-transitions.e2e.ts` checks the saved row, the manifest names and the reload.
- `catalogs.discover` keeps a List and its extra catalogs in Discover and removes them from Home and search. Open **Settings** for a List, expand **Filters & extra catalogs**, select **Discover only**, and save. Update the linked addon or reinstall. Check persistence and reversal in `test/catalog-features.e2e.ts`, the built-in List in `test/new-titles.e2e.ts`, and the Home rows and Discover menu in `test/stremio-catalogs.e2e.ts` with `live-regression`.
- `catalogs.queue` shows the Letterboxd queue state on the link check, the preview, and the sync line, and the Stremio card "Your Letterboxd list is on its way" when a Catalog without a cache waits more than 10 s.

## How to get to it (user POV)

Paste a new List on Configure or choose `Preview Test catalog` for a saved List. Choose `Add New titles` in Quick add, then edit `Sort order` or open Settings to filter and move the List. After Save, use `Open Stremio Web` or copy the Addon URL. Stremio reads `/{account}/manifest.json` and the manifest's Catalog and metadata URLs.

## Driving it with real data, toolkit, and e2e integration

Preconditions: when catalog sorting, filtering, enrichment, or poster logic depends on upstream fields, verify against real Provider and metadata APIs per [real-data verification](../references/live-data.md) first. Toolkit preview fixtures and integration fixtures serve as deterministic regression suites alongside live checks. Hosted Stremio Web and live IMDb require network access.

- Run `bun run test:toolkit:replay`. `toolkit/catalog-preview.e2e.ts`, `new-titles.e2e.ts`, and `ui.e2e.ts` check preview requests, Title links, unsaved settings, copy fallback, and install-link construction. `toolkit/letterboxd-queue.e2e.ts` checks the queue states and that each retry sends the ticket.
- For `catalogs.queue`, the backend tests `src/test/letterboxd-queue-catalog.test.ts` and the queue cases of `src/providers/test/letterboxd.test.ts` check the Stremio card, the stale Catalog served at once, the incomplete Catalog and its background read. `supabase/tests/letterboxd_queue.sql` checks the queue order in Postgres. `bun run --cwd apps/backend stress:letterboxd-gate --target pg --rate 40` loads it against a disposable Postgres.
- Run `CI=1 bun run --filter @stremlist/e2e test:e2e --tag local test/catalog-preview.e2e.ts test/new-titles.e2e.ts test/addon-api.e2e.ts test/catalog-features.e2e.ts --trace on`. Require Catalog Titles and manifest contents to match saved settings. Preserve assertions that preview has no persistent side effects.
- For `catalogs.providers`, run `CI=1 bun run --filter @stremlist/e2e test:e2e --tag local test/provider-stremio.e2e.ts --trace on`. It uses a fixture backend. Require each Provider's List to have a movie and a series Catalog in the manifest, each Catalog to serve its fixture Title, movie meta from the cache, null series meta, and no streams without Actions. The `@live-regression` test of the same file installs the fixture backend's Addon URL in hosted Stremio Web and requires each Discover page to show the Catalog's Title.
- For `catalogs.watched`, use the same local `test/provider-stremio.e2e.ts` run. Compare the preview, saved configuration, search and addon results for mixed and split Catalogs. Check that changing New titles leaves the source List intact and that hiding Titles does not enable Watch tracking.
- For `catalogs.posters`, `toolkit/poster-source.e2e.ts` checks that the preview switches source without a new request, RPDB with and without a key, the kept key, the example posters (one row with no page overflow at 1280 and 390 px), and the saved body. Run `CI=1 bun run --filter @stremlist/e2e test:e2e --tag local test/poster-source.e2e.ts --trace on`. Its fixture backend answers TMDB `/find` (Shawshank has a poster, Breaking Bad has none) and can fail every TMDB request with `E2E_TMDB_STATUS`. Require the saved `poster_source`, the reload, the Catalog and meta posters, the stored `title_posters` rows (TMDB and, with the real key, TheTVDB), no TMDB request on a cached read, IMDb posters for another Account, RPDB posters with a key, the key kept under TMDB, and IMDb posters during an outage. Backend tests `src/titles/test/poster-source.test.ts` and `src/titles/test/title-posters.test.ts` cover the same rules without a database. For live TheTVDB coverage, set `TVDB_LIVE_API_KEY` and run `CI=1 bun run --filter @stremlist/e2e test:e2e --tag live-tvdb` and `STREMLIST_LIVE_TESTS=1 bun run --cwd apps/backend vp test run src/titles/test/poster-source.live.test.ts src/titles/test/title-posters.live.test.ts`. CI supplies the secret only in the separate live job. The backend test config clears `TVDB_API_KEY`, so other tests never reach TheTVDB.
- Run `CI=1 bun run --filter @stremlist/e2e test:e2e --tag live-smoke test/stremio-install.e2e.ts test/stremio-catalogs.e2e.ts test/stremio-meta.e2e.ts --trace on`. Require the installed addon and Catalog Titles in hosted Stremio. Run the same files under `live-regression` for their additional tagged cases.

## Gotchas

- A local HTTP Addon URL has no desktop `stremio://` install link. The app requires HTTPS without an explicit port for that link.
- IMDb is the only Provider with live Stremio Web tests on real data. The other Providers reach Stremio Web only with fixture data.
- Hosted Stremio is an external dependency. A generated link alone does not prove installation.
- Real RPDB poster delivery, playback, and desktop protocol handling require separate verification.
- Real TMDB answers are not covered: the fixture only stands in for TMDB `/find`. Posters from both sources can carry logos of streaming services, so no check promises clean art.
