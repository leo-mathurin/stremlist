import type { ProviderId } from "@stremlist/shared/providers";
import { PROVIDER_IDS } from "@stremlist/shared/providers";
import { z } from "zod";
import { supabase } from "../lib/supabase";
import type { HistoryConnection } from "./title-history";

export const connectionIdentitySchema = z.object({
  accountId: z.string(),
  provider: z.enum(PROVIDER_IDS),
  authorization: z.string(),
});

/** Identifies the exact authorization that produced private cached data. */
export type ConnectionIdentity = z.infer<typeof connectionIdentitySchema>;

/** Known authorization versions for one Account from the current request context. */
export interface KnownAuthorizations {
  accountId: string;
  byProvider: ReadonlyMap<ProviderId, { authorization: string }>;
}

/**
 * The Provider user and creation time of the Connection, read in the same
 * request that checks its authorization. Null when the Connection is gone or
 * has another authorization. Throws on a database outage.
 */
export async function readCurrentConnection(identity: ConnectionIdentity) {
  const { data, error } = await supabase
    .from("connections")
    .select("authorization_version, provider_username, created_at")
    .eq("account_id", identity.accountId)
    .eq("provider", identity.provider)
    .maybeSingle();
  if (error) throw error;
  if (data?.authorization_version !== identity.authorization) return null;
  return {
    user: data.provider_username,
    connectedAt: data.created_at,
  } satisfies HistoryConnection;
}

/** Fail closed, including on a database outage; never trust local cleanup. */
export async function isCurrentConnection(
  identity: ConnectionIdentity,
  known?: KnownAuthorizations,
) {
  if (known) {
    if (known.accountId !== identity.accountId) return false;
    return (
      known.byProvider.get(identity.provider)?.authorization ===
      identity.authorization
    );
  }
  return (await readCurrentConnection(identity)) !== null;
}
