import type { ActionKind, ProviderId } from "@stremlist/shared/providers";
import { PROVIDERS } from "@stremlist/shared/providers";
import { bingersProvider } from "./bingers";
import { imdbProvider } from "./imdb";
import { justwatchProvider } from "./justwatch";
import { letterboxdProvider } from "./letterboxd";
import { mdblistProvider } from "./mdblist";
import { plexProvider } from "./plex";
import { senscritiqueProvider } from "./senscritique";
import { simklProvider } from "./simkl";
import { traktProvider } from "./trakt";
import type { ProviderAdapter } from "./types";

export { isProviderEnabled } from "./kill-switch";

const ADAPTERS: Record<ProviderId, ProviderAdapter> = {
  imdb: imdbProvider,
  trakt: traktProvider,
  simkl: simklProvider,
  mdblist: mdblistProvider,
  plex: plexProvider,
  justwatch: justwatchProvider,
  senscritique: senscritiqueProvider,
  letterboxd: letterboxdProvider,
  bingers: bingersProvider,
};

export function getProvider(id: ProviderId) {
  return ADAPTERS[id];
}

/** Whether the Provider supports this kind of Action. */
export function supportsAction(id: ProviderId, kind: ActionKind) {
  return PROVIDERS[id].actions.includes(kind);
}
