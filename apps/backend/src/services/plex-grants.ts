import { decryptSecret, encryptStable } from "../lib/crypto";
import { supabase } from "../lib/supabase";
import { plexAccount } from "../providers/plex/auth";
import { isProviderEnabled } from "../providers/kill-switch";

export async function registerPlexGrant(token: string) {
  try {
    const { error } = await supabase
      .from("plex_grant_revocations")
      .insert({ sealed_token: encryptStable(token) });
    if (error) throw error;
  } catch (error) {
    await plexAccount
      .revoke(token)
      .catch(() => console.warn("Plex could not revoke an unsaved device"));
    throw error;
  }
}

/** Disconnect attempts sign-out immediately. The next monitor run retries failures. */
export async function revokePendingPlexGrants(accountId?: string) {
  if (!isProviderEnabled("plex")) return;
  const { data, error } = await supabase.rpc(
    "claim_plex_revocations",
    accountId ? { p_account_id: accountId } : {},
  );
  if (error) {
    console.warn("Could not check pending Plex sign-outs");
    return;
  }
  await Promise.all(
    data.map(async ({ sealed_token }) => {
      try {
        await plexAccount.revoke(decryptSecret(sealed_token));
        const { error: deleteError } = await supabase
          .from("plex_grant_revocations")
          .delete()
          .eq("sealed_token", sealed_token);
        if (deleteError) throw deleteError;
      } catch {
        console.warn("Plex sign-out will be retried");
      }
    }),
  );
}
