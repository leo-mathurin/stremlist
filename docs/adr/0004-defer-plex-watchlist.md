# Defer the Plex Watchlist as a Source list

Decision on 2026-12-02. Defer the Plex adapter. Plex documents an RSS feed, but clients have observed that it can omit Titles still on the Watchlist. The known route for a complete read requires a Plex account token with broader access than this feature needs. The production service does not collect a Plex token or feed URL.

## Access methods

- **RSS Share link.** A Plex Pass subscriber can generate a feed for their own Watchlist in Plex settings. A separate feed combines friends' Watchlists. The personal feed is the closest fit for a read-only adapter because the URL grants access without a Connection. A Watchlist owner reported receiving only the first 25 entries, with no next-page link. Plex gives no completeness guarantee in its feed instructions. A successful Refresh would therefore risk dropping older Titles. Keeping every Title ever seen would also keep Titles the owner removed. [Plex Watchlist support](https://support.plex.tv/articles/universal-watchlist/) · [Firsthand pagination report](https://forums.plex.tv/t/watchlist-rss-feed-capped-at-25-items/933961)
- **Public profile.** An owner can make their Watchlist visible on their Plex profile. A signed-out visitor can read movie and series links there. In the test below, the profile showed only 15 of 31 Titles. Its link to the full Watchlist opened an error page. [Plex profile settings](https://support.plex.tv/articles/profile/)
- **Discover Connection.** The Watchlist lives on Plex's hosted Discover service. Plex publishes an API for Plex Media Server and a PIN sign-in flow for third-party apps. The server API reference does not document the hosted Watchlist route. A community client pages through Discover and then requests metadata for each entry. On 2026-12-02, a GET to `discover.provider.plex.tv/library/sections/watchlist/all` and a Watchlist query to `community.plex.tv/api` both returned HTTP 401 without a token. The documented PIN flow grants account access. We found no grant limited to reading a Watchlist. [Plex API reference](https://developer.plex.tv/pms/) · [Plex sign-in flow](https://forums.plex.tv/t/authenticating-with-plex/609370) · [Watchlistarr implementation](https://github.com/fezster/watchlistarr/blob/bbebdc2970d84393997327c861813d8e6ce01d78/src/main/scala/plex/PlexUtils.scala)

## Title IDs and terms

A published JSON feed sample contains `imdb://tt14641788` and `tmdb://829280` in the same movie's `guids` array. Separate Discover detail samples carry both ID types in `Guid[].id` for a movie and a series. An adapter could use the IMDb ID directly or resolve a TMDB ID through the shared resolver. The samples establish the format only. The Connection test below measures ID coverage on a live Watchlist. [Feed sample](https://github.com/fezster/watchlistarr/blob/bbebdc2970d84393997327c861813d8e6ce01d78/src/test/resources/watchlist.json) · [Movie sample](https://github.com/fezster/watchlistarr/blob/bbebdc2970d84393997327c861813d8e6ce01d78/src/test/resources/single-item-plex-metadata2.json) · [Series sample](https://github.com/fezster/watchlistarr/blob/bbebdc2970d84393997327c861813d8e6ce01d78/src/test/resources/single-item-plex-metadata.json)

Plex describes sharing a Watchlist and generating a feed as intended uses. Section 1 of its terms grants personal, non-commercial use and restricts running a service for third parties. We found no express grant for Stremlist to poll the undocumented hosted API on behalf of its Accounts. That uncertainty and the scope of the token weigh against a Connection. [Plex Watchlist sharing](https://watch.plex.tv/watchlist/all) · [Plex Terms of Service, section 1](https://www.plex.tv/about/privacy-legal/plex-terms-of-service/)

## Public profile test on 2026-12-03

The test account started with an empty Watchlist. With Watchlist visibility set to **Anyone**, a signed-out browser could see both _Oppenheimer_ and _Lupin_ on the profile. After adding more Titles, the owner's Watchlist contained 31 distinct movie and series links. A fresh request for the public profile without cookies returned the newest 15. Both original Titles were absent from the HTML. The profile's own “Watchlist” link pointed to `/u/<username>/watchlist`. Following it signed out showed “Nothing to see here!” A direct read returned HTTP 200 with the page title `404 - Not Found`.

After restoring **Friends Only**, a fresh signed-out profile read showed no Watchlist section. A Provider using the profile alone could respect that privacy setting, but a Refresh would silently drop 16 valid Titles in this case.

## Connection test on 2026-12-03

A disposable client used Plex’s documented PIN flow with the test account. The Watchlist stayed set to **Friends Only**. The account started empty. We added the same 31 movies and series as in the public profile test and compared the distinct title links in the signed-in Plex UI with the Discover results.

With the token in the `X-Plex-Token` header and `includeGuids=1`, the Watchlist endpoint returned HTTP 200 on all four pages. For a requested page size of 10, offsets 0, 10, 20 and 30 returned 10, 10, 10 and 1 entries. Each page reported a total of 31. The 31 distinct Plex keys matched the owner's Watchlist. Every entry carried an IMDb ID and a TMDB ID in `Guid[].id`. A separate metadata read per Title confirmed the IMDb IDs, so the four list requests alone were sufficient for this account.

Stremlist's existing enrichment and Stremio metadata functions resolved all 31 IMDb IDs. A temporary local addon served the results in two Catalogs. In a fresh Stremio Web session, the distinct detail links on Discover matched all 25 movie IDs and all six series IDs. This exercised the client with real data. The test did not install a Plex Provider in the Stremlist configuration UI or store a Connection in Stremlist.

Removing one series reduced the next Discover read to 30 and removed that series. After cleanup, both Discover and the owner's Plex UI showed an empty Watchlist. Revoking the test token returned HTTP 204. A subsequent account request with the same token returned HTTP 401.

## When to revisit

Prefer a public link if a test account demonstrates a complete Watchlist read. Compare the Catalog in Stremio with the owner's list, including a movie, a series and a Title beyond the first page. Remove a Title and Refresh, then make the Watchlist private or revoke the Share link and confirm that the Catalog clears. The Connection test confirms that a complete read and Stremio display are technically feasible. Before offering a Connection in production, resolve whether Plex permits the hosted use and whether holding an account-wide token is acceptable for this read-only feature.
