import { PROVIDERS } from "@stremlist/shared/providers";
import type { WatchSource } from "@stremlist/shared/catalog-settings";

type Option = {
  id: WatchSource;
  selected: boolean;
  connected: boolean;
  toggle: () => void;
};
export type Choices = { options: Option[]; describedBy: string };
export function sourceName(id: WatchSource) {
  return id === "stremio" ? "Stremio" : PROVIDERS[id].label;
}
