import { useEffect, useState } from "react";
import { CONNECTION_SOURCES, isProviderId } from "@stremlist/shared/providers";
import type { ConnectionSource, ProviderId } from "@stremlist/shared/providers";
import type { ConnectionSummary } from "@stremlist/shared/stremio.types";
import { api } from "../lib/api";

async function fetchConnectionSources(accountId: string, provider: ProviderId) {
  const fallback = CONNECTION_SOURCES[provider] ?? [];
  try {
    const res = await api[":accountId"].connections[":provider"].sources.$get({
      param: { accountId, provider },
    });
    const body = await res.json();
    return res.ok && "sources" in body ? body.sources : fallback;
  } catch {
    return fallback;
  }
}

/**
 * What each Connection of the Account unlocks. It depends on the account
 * (its own lists), so the page asks the backend once the Connections are
 * known. Each Provider's lists show as soon as it answers: a slow one, such as
 * a Plex server that is off, does not hold back the others.
 */
export function useConnectionSources(
  accountId: string | null,
  connections: ConnectionSummary[],
) {
  const [connectionSources, setConnectionSources] = useState<
    Partial<Record<ProviderId, ConnectionSource[]>>
  >({});
  const connectedKey = connections.map((c) => c.provider).join(",");

  const active = !!accountId && !!connectedKey;

  useEffect(() => {
    if (!accountId || !connectedKey) return;
    let cancelled = false;
    const providers = connectedKey.split(",").filter(isProviderId);
    for (const provider of providers) {
      void fetchConnectionSources(accountId, provider).then((sources) => {
        if (cancelled) return;
        setConnectionSources((current) => ({
          ...current,
          [provider]: sources,
        }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [accountId, connectedKey]);

  return active ? connectionSources : {};
}
