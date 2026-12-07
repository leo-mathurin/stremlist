import type { ProviderId } from "@stremlist/shared/providers";
import { PROVIDER_IDS } from "@stremlist/shared/providers";
import { z } from "zod";
import { supabase } from "../lib/supabase";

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
  const { data, error } = await supabase
    .from("connections")
    .select("authorization_version")
    .eq("account_id", identity.accountId)
    .eq("provider", identity.provider)
    .maybeSingle();
  if (error) throw error;
  return data?.authorization_version === identity.authorization;
}
