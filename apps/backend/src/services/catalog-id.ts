import { CATALOG_PRESETS } from "@stremlist/shared/catalog-settings";
import type { CatalogPreset } from "@stremlist/shared/catalog-settings";
import type { CatalogType } from "@stremlist/shared/constants";
const LIST_PREFIX = "wl-";
const LIST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function buildCatalogId(
  listId: string,
  type: CatalogType,
  preset?: CatalogPreset,
) {
  return `${LIST_PREFIX}${listId}-${type}${preset ? `--${preset}` : ""}`;
}

const NEW_TITLES_PREFIX = "new-titles-";

export function buildNewTitlesCatalogId(
  type: CatalogType,
  preset?: CatalogPreset,
) {
  return `${NEW_TITLES_PREFIX}${type}${preset ? `--${preset}` : ""}`;
}

export function parseCatalogId(catalogId: string) {
  const [base, suffix, ...rest] = catalogId.split("--");
  const preset = CATALOG_PRESETS.find((option) => option.id === suffix)?.id;
  if (rest.length > 0 || (suffix !== undefined && !preset)) return null;
  const type = (["movie", "series", "mixed"] as const).find((option) =>
    base.endsWith(`-${option}`),
  );
  if (!type) return null;
  if (base === `${NEW_TITLES_PREFIX}${type}`) {
    return { kind: "new-titles" as const, type, preset };
  }
  const listId = base.slice(LIST_PREFIX.length, -(type.length + 1));
  return base.startsWith(LIST_PREFIX) && LIST_ID_PATTERN.test(listId)
    ? { kind: "list" as const, listId, type, preset }
    : null;
}
