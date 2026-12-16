import { createContext } from "react";

type WatchAction = {
  kind: "save" | "upgrade" | "connect";
  run: () => void;
  disabled?: boolean;
};

type WatchStatus = {
  linked: boolean;
  busy: boolean;
  action?: WatchAction;
};

export const WatchStatusContext = createContext<WatchStatus>({
  linked: false,
  busy: false,
});
