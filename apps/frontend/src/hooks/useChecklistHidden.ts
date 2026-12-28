import { useCallback, useState } from "react";
import { readStorage, writeStorage } from "../lib/storage";

function hiddenStorageKey(legacyKey: string) {
  return `stremlist:v2-checklist-hidden:${legacyKey}`;
}

/**
 * Whether the Stremlist 2.0 card of a v1 install (`legacyKey`) is closed in
 * this browser, and a setter that remembers it. Without storage the choice
 * lasts until the page closes.
 */
export function useChecklistHidden(legacyKey: string | null) {
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const hidden = legacyKey
    ? (chosen[legacyKey] ??
      readStorage("local", hiddenStorageKey(legacyKey)) === "1")
    : false;
  const setHidden = useCallback(
    (next: boolean) => {
      if (!legacyKey) return;
      writeStorage("local", hiddenStorageKey(legacyKey), next ? "1" : null);
      setChosen((current) => ({ ...current, [legacyKey]: next }));
    },
    [legacyKey],
  );
  return [hidden, setHidden] as const;
}
