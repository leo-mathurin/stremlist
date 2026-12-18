import { providerFetch } from "../../providers/http";
import { traktProvider } from "../../providers/trakt";
import { ContractMismatch } from "./contract-mismatch";
import { findTmdbPosterPath, isTmdbPosterPath } from "../../titles/tmdb";

const TRAKT_REF = "lists/37675686";
const PAGE_SIZE = 250;
const EXPECTED = { imdbId: "tt0015064", tmdbId: 5991, traktId: 3420 };
const POSTER_FILM = { id: "tt0111161", type: "movie" } as const;
const TMDB_CDN = "https://image.tmdb.org";
const HEAD_BYTES = 12;

/** Verify Trakt page-2 recovery and IDs on the Sight & Sound public film list. */
export async function checkPagination() {
  const snap = await traktProvider.fetchSource(TRAKT_REF, {
    connection: null,
    forceRefresh: true,
  });
  if (snap.visitorCapped)
    throw new ContractMismatch("Trakt pagination: visitor capped");
  if (!snap.complete || snap.entries.length <= PAGE_SIZE)
    throw new ContractMismatch("Trakt pagination: incomplete pagination");
  const match = snap.entries
    .slice(PAGE_SIZE)
    .find(
      (e) =>
        e.imdbId === EXPECTED.imdbId ||
        e.externalIds?.tmdb?.id === EXPECTED.tmdbId ||
        e.externalIds?.trakt === EXPECTED.traktId,
    );
  if (!match)
    throw new ContractMismatch("Trakt pagination: page-2 film missing");
  if (match.type !== "movie" || match.imdbId !== EXPECTED.imdbId)
    throw new ContractMismatch("Trakt pagination: IMDb identifier mismatch");
  const tmdb = match.externalIds?.tmdb;
  if (tmdb?.id !== EXPECTED.tmdbId || tmdb.type !== "movie")
    throw new ContractMismatch("Trakt pagination: TMDB identifier mismatch");
}

async function readHead(body: ReadableStream<Uint8Array> | null) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const out = new Uint8Array(HEAD_BYTES);
  let offset = 0;
  try {
    for (let i = 0; offset < HEAD_BYTES && i < 16; i++) {
      const { done, value } = await reader.read();
      if (done) break;
      const n = Math.min(value.byteLength, HEAD_BYTES - offset);
      out.set(value.subarray(0, n), offset);
      offset += n;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return out.subarray(0, offset);
}

const eq = (b: Uint8Array, at: number, sig: number[]) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);

const isImageBytes = (b: Uint8Array) =>
  eq(b, 0, [0xff, 0xd8, 0xff]) ||
  eq(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ||
  (eq(b, 0, [0x52, 0x49, 0x46, 0x46]) && eq(b, 8, [0x57, 0x45, 0x42, 0x50]));

/** Verify uncached TMDB poster resolution and bounded image bytes from its CDN. */
export async function checkPoster() {
  const path = await findTmdbPosterPath(POSTER_FILM);
  if (!path || !isTmdbPosterPath(path) || path.includes(".."))
    throw new ContractMismatch("Poster contract: missing poster path");
  const pathname = `/t/p/w500${path}`;
  const url = new URL(pathname, TMDB_CDN);
  if (url.origin !== TMDB_CDN || url.pathname !== pathname)
    throw new ContractMismatch("Poster contract: untrusted poster URL");
  const signal = AbortSignal.timeout(10_000);
  const res = await providerFetch(url.toString(), {
    headers: { Accept: "image/*", Range: `bytes=0-${HEAD_BYTES - 1}` },
    redirect: "manual",
    retryOn429: false,
    signal,
  });
  try {
    if (res.status !== 200 && res.status !== 206)
      throw new ContractMismatch("Poster contract: unexpected CDN status");
    if (!res.headers.get("content-type")?.toLowerCase().startsWith("image/"))
      throw new ContractMismatch("Poster contract: unexpected content type");
    if (!isImageBytes(await readHead(res.body)))
      throw new ContractMismatch("Poster contract: invalid image bytes");
  } finally {
    if (!res.body?.locked) await res.body?.cancel().catch(() => undefined);
  }
}
