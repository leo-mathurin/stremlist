import { ProviderMark } from "../brand";
import type { WatchSource } from "@stremlist/shared/catalog-settings";
export function Mark({ id }: { id: WatchSource }) {
  return id === "stremio" ? (
    <img className="size-5 shrink-0" alt="" src="/stremio.png" />
  ) : (
    <ProviderMark provider={id} className="size-5" />
  );
}
