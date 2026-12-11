import { connectionProviders, listSources } from "@stremlist/shared/list-merge";
import type { MergeableList } from "@stremlist/shared/list-merge";
import {
  DEFAULT_METADATA_LANGUAGE,
  isMetadataLanguage,
} from "@stremlist/shared/metadata-language";
import {
  DEFAULT_POSTER_SOURCE,
  isPosterSource,
} from "@stremlist/shared/poster";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import { z } from "zod";
import { isProviderId, listTypeOf } from "@stremlist/shared/providers";
import type { ProviderId } from "@stremlist/shared/providers";
import type { ConnectionSummary } from "@stremlist/shared/stremio.types";
import type { AccountForm } from "./account-config";
import type { ListSyncState } from "./list-sync";
import { keptNewTitles } from "./new-titles";

/** Providers of a List whose Connection the Account does not have. */
export function missingConnections(
  list: MergeableList,
  connections: ConnectionSummary[],
) {
  return connectionProviders(list).filter(
    (provider) =>
      !connections.some((connection) => connection.provider === provider),
  );
}

const TRAKT_CUT_TYPES = new Set(
  ["watchlist", "favorites", "ratings", "history", "collection"].map(
    (kind) => `trakt:users/{user}/${kind}`,
  ),
);

/**
 * Whether the configure page tells a List's user that Trakt shows only part
 * of it. Since 2026-12-10, Trakt gives a read without a token only the
 * latest 25 items of a user's watchlist, favorites, ratings, history and
 * collection. With a working Trakt Connection, Stremlist reads them in full.
 * A List that refreshed with fewer than 20 Titles fits in the cut, so it
 * gets no notice.
 */
export function traktCutsList(
  list: MergeableList,
  connections: ConnectionSummary[],
  sync: ListSyncState | null,
) {
  if (sync?.kind !== "synced" || (sync.titleCount ?? 0) < 20) return false;
  const trakt = connections.find(
    (connection) => connection.provider === "trakt",
  );
  if (trakt && !trakt.needsRenewalSince) return false;
  return listSources(list).some(
    ({ provider, sourceRef }) =>
      provider === "trakt" &&
      TRAKT_CUT_TYPES.has(listTypeOf(provider, sourceRef)),
  );
}

/**
 * The Provider that a List row asks to connect: the one of the Connection
 * problem in its sync status (in a merged List, of the Source list with the
 * problem), else the first missing Connection, else the List's Provider.
 */
export function connectProviderOf(
  list: MergeableList,
  sync: ListSyncState | null,
  missing: ProviderId[],
) {
  return (
    (sync?.kind === "connection" ? sync.source?.provider : undefined) ??
    missing.at(0) ??
    list.provider
  );
}

/**
 * Identifies the Account's Connections to the Providers of a List's Source
 * lists, or "". It changes when one of them is connected, disconnected,
 * connected again, marked for renewal or working again: then a Catalog
 * preview can read something else.
 */
export function previewConnectionKey(
  list: MergeableList,
  connections: ConnectionSummary[],
) {
  return [...new Set(listSources(list).map((source) => source.provider))]
    .map((provider) => {
      const connection = connections.find(
        (entry) => entry.provider === provider,
      );
      return connection
        ? `${provider}:${connection.connectedAt}:${connection.username ?? ""}:${connection.needsRenewalSince ?? ""}`
        : "";
    })
    .filter(Boolean)
    .join(",");
}

/** The Account created in this tab, so its Addon URL warning stays visible. */
export const NEW_ACCOUNT_STORAGE = "stremlist:new-account";

const CONNECT_DRAFT_STORAGE = "stremlist:connect-draft";
const CONNECT_START_STORAGE = "stremlist:connect-start";

/**
 * Keep the edits of an Account, or of a new setup (`accountId` null), while
 * the browser is on the Provider's consent page.
 */
export function keepDraft(accountId: string | null, form: AccountForm) {
  try {
    sessionStorage.setItem(
      CONNECT_DRAFT_STORAGE,
      JSON.stringify({ accountId, form }),
    );
  } catch {}
}

export function dropDraft() {
  try {
    sessionStorage.removeItem(CONNECT_DRAFT_STORAGE);
  } catch {}
}

type KeptForm = Omit<
  AccountForm,
  "newTitles" | "posterSource" | "metadataLanguage" | "catalogNamePrefix"
> & {
  newTitles?: unknown;
  newTitlesEnabled?: unknown;
  posterSource?: unknown;
  metadataLanguage?: unknown;
  catalogNamePrefix?: unknown;
};

function isKeptForm(form: unknown): form is KeptForm {
  return (
    typeof form === "object" &&
    form !== null &&
    "lists" in form &&
    Array.isArray(form.lists)
  );
}

/** Filters kept before Lists had several genres read `genre` as `genres`. */
export function keptCatalogSettings(settings: CatalogSettings) {
  if (!("genre" in settings)) return settings;
  const { genre, ...rest } = settings;
  return typeof genre === "string" && !rest.genres
    ? { ...rest, genres: [genre] }
    : rest;
}

/** The kept edits of this Account or new setup, without taking them. */
export function readDraft(accountId: string | null) {
  try {
    const raw = sessionStorage.getItem(CONNECT_DRAFT_STORAGE);
    if (!raw) return null;
    const draft: unknown = JSON.parse(raw);
    if (
      !(
        typeof draft === "object" &&
        draft !== null &&
        "accountId" in draft &&
        draft.accountId === accountId &&
        "form" in draft &&
        isKeptForm(draft.form)
      )
    )
      return null;
    const form = draft.form;
    const newTitles = keptNewTitles(form);
    const newTitlesFilters = newTitles.settings.catalogSettings;
    return {
      ...form,
      lists: form.lists.map((list) => ({
        ...list,
        catalogSettings: keptCatalogSettings(list.catalogSettings),
      })),
      newTitles: newTitlesFilters
        ? {
            ...newTitles,
            settings: {
              ...newTitles.settings,
              catalogSettings: keptCatalogSettings(newTitlesFilters),
            },
          }
        : newTitles,
      posterSource: isPosterSource(form.posterSource)
        ? form.posterSource
        : form.rpdbApiKey.trim()
          ? "rpdb"
          : DEFAULT_POSTER_SOURCE,
      metadataLanguage: isMetadataLanguage(form.metadataLanguage)
        ? form.metadataLanguage
        : DEFAULT_METADATA_LANGUAGE,
      catalogNamePrefix: form.catalogNamePrefix !== false,
    } satisfies AccountForm;
  } catch {
    return null;
  }
}

/** The kept edits of this Account or new setup, once: taking forgets them. */
export function takeDraft(accountId: string | null) {
  const draft = readDraft(accountId);
  dropDraft();
  return draft;
}

/**
 * A connect that this browser started. Only this browser has `browserKey`:
 * the backend completes the authorization only with it, so a consent link
 * that another person opens links nothing.
 */
export interface ConnectStart {
  provider: ProviderId;
  /** The Account to connect, or null for a new setup. */
  accountId: string | null;
  browserKey: string;
}

const storedConnectStart = z.object({
  provider: z.string().refine(isProviderId),
  accountId: z.string().nullable(),
  browserKey: z.string(),
});

export function rememberConnectStart(start: ConnectStart) {
  try {
    sessionStorage.setItem(CONNECT_START_STORAGE, JSON.stringify(start));
  } catch {}
}

/** The connect this browser started, once: taking it forgets it. */
export function takeConnectStart() {
  try {
    const raw = sessionStorage.getItem(CONNECT_START_STORAGE);
    sessionStorage.removeItem(CONNECT_START_STORAGE);
    if (!raw) return null;
    const start = storedConnectStart.safeParse(JSON.parse(raw));
    return start.success ? start.data : null;
  } catch {
    return null;
  }
}

/** The Provider's answer, as the backend callback puts it in the fragment. */
export interface ConnectAnswer {
  provider: ProviderId;
  state: string;
  code: string | null;
  error: string | null;
}

export function parseConnectAnswer(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const provider = params.get("oauth");
  const state = params.get("state");
  if (!provider || !isProviderId(provider) || !state) return null;
  return {
    provider,
    state,
    code: params.get("code"),
    error: params.get("oauth_error"),
  };
}
