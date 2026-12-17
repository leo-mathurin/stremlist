import type { WatchSource } from "@stremlist/shared/catalog-settings";
import { createContext } from "react";

type WatchAction = {
  kind: "save" | "upgrade" | "connect";
  run: () => void;
  disabled?: boolean;
};

type WatchStatus = {
  connectProvider?: (id: Exclude<WatchSource, "stremio">) => void;
  canConnect?: (id: Exclude<WatchSource, "stremio">) => boolean;
  linked: boolean;
  busy: boolean;
  action?: WatchAction;
};

export const WatchStatusContext = createContext<WatchStatus>({
  linked: false,
  busy: false,
});
