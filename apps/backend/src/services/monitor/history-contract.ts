import { readMdblistHistory } from "../../providers/mdblist";
import { membershipFrom } from "../../providers/simkl/actions";
import { freshLibrary } from "../../providers/simkl/library";
import { traktActions } from "../../providers/trakt/actions";
import type { ConnectionAccess, Membership } from "../../providers/types";
import type { LibraryItem } from "../stremio";
import { watchedVideos } from "../watch/bitfield";
import { seriesVideos } from "../watch/library";
import { readLibraryItems, readLibraryMeta } from "../watch/pace";
import { fromLibrary } from "../watch/visibility";
import { ContractMismatch } from "./contract-mismatch";

const FILM = "tt0133093";
const COMPLETED = "tt7366338";
const PARTIAL = "tt0185906";
const TITLES = [
  { id: FILM, type: "movie" as const },
  { id: COMPLETED, type: "series" as const },
  { id: PARTIAL, type: "series" as const },
];

function checkEpisodes(id: string, episodes: Set<string>) {
  const count = id === COMPLETED ? 5 : 1;
  for (let n = 1; n <= count; n++)
    if (!episodes.has(`${id}:1:${n}`))
      throw new ContractMismatch("Missing watched episode");
  if (id === PARTIAL && episodes.has(`${id}:1:2`))
    throw new ContractMismatch("Unseen episode marked watched");
}

async function checkVisibility(
  items: LibraryItem[],
  history?: Pick<Membership, "watched" | "watchedEpisodes">,
) {
  const videos = new Map(
    await Promise.all(
      [COMPLETED, PARTIAL].map(
        async (id) => [id, await seriesVideos(id, "no-store")] as const,
      ),
    ),
  );
  if (!history) {
    for (const [id, list] of videos) {
      const field = items.find((i) => i._id === id && i.type === "series")
        ?.state?.watched;
      checkEpisodes(id, watchedVideos(field, list));
    }
  }
  const result = await fromLibrary(
    TITLES,
    items,
    (id) => Promise.resolve(videos.get(id) ?? []),
    Date.now(),
    undefined,
    history && {
      watched: new Set(history.watched),
      episodes: new Set(history.watchedEpisodes),
    },
  );
  if (
    result.status !== "ok" ||
    !result.hidden.has(FILM) ||
    !result.hidden.has(COMPLETED) ||
    result.hidden.has(PARTIAL)
  )
    throw new ContractMismatch("Visibility contract mismatch");
}

export async function checkStremio(key: string) {
  const meta = new Map(await readLibraryMeta(key));
  if (!TITLES.every((t) => meta.has(t.id)))
    throw new ContractMismatch("Missing Stremio library metadata");
  const items = await readLibraryItems(
    key,
    TITLES.map((t) => t.id),
  );
  await checkVisibility(items);
}

export async function checkHistory(access: ConnectionAccess | string) {
  const history =
    typeof access === "string"
      ? await readMdblistHistory(access)
      : access.provider === "trakt"
        ? await traktActions.getMembership(access)
        : membershipFrom(await freshLibrary(access));
  if (history.ratings[FILM] !== 8)
    throw new ContractMismatch("Rating mismatch");
  if (!TITLES.every((t) => history.watched.includes(t.id)))
    throw new ContractMismatch("Missing watched title");
  const episodes = new Set(history.watchedEpisodes);
  checkEpisodes(COMPLETED, episodes);
  checkEpisodes(PARTIAL, episodes);
  await checkVisibility([], history);
}
