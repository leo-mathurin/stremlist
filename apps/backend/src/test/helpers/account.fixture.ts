import type { Tables } from "@stremlist/shared/database";
import type { ProviderId } from "@stremlist/shared/providers";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { createHash } from "node:crypto";
import { encryptSecret } from "../../lib/crypto";
import { db } from "./mock-supabase";
import { accountRow, connectionRow, listRow } from "./rows";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

export function useTestEncryptionKey() {
  process.env.CONNECTION_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
}

export const LIST_IDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
] as const;

export function seedAccount(overrides: Partial<Tables<"accounts">> = {}) {
  return accountRow.parse(db.insert("accounts", overrides));
}

/** An Account that Stremio reaches through its Legacy alias. */
export function seedLegacyAccount(
  imdbUserId: string,
  overrides: Partial<Tables<"accounts">> = {},
) {
  return seedAccount({ legacy_imdb_user_id: imdbUserId, ...overrides });
}

export function seedList(
  accountId: string,
  overrides: Partial<Tables<"lists">> & { source_ref: string },
) {
  return listRow.parse(
    db.insert("lists", {
      account_id: accountId,
      provider: "imdb",
      ...overrides,
    }),
  );
}

interface ConnectionSeed {
  accessToken?: string;
  refreshToken?: string | null;
  expiresAt?: Date | null;
  username?: string | null;
}

/** A Connection stored the way saveConnection stores it (encrypted). */
export function seedConnection(
  accountId: string,
  provider: ProviderId,
  seed: ConnectionSeed = {},
) {
  useTestEncryptionKey();
  const refreshToken =
    seed.refreshToken === undefined ? "refresh-token" : seed.refreshToken;
  const row = db.insert("connections", {
    account_id: accountId,
    provider,
    provider_username: seed.username === undefined ? "leo" : seed.username,
    access_token: encryptSecret(seed.accessToken ?? "access-token"),
    refresh_token: refreshToken ? encryptSecret(refreshToken) : null,
    redirect_uri: "https://api.stremlist.test/oauth/" + provider + "/callback",
    expires_at:
      seed.expiresAt === undefined
        ? new Date(Date.now() + 24 * 60 * 60_000).toISOString()
        : (seed.expiresAt?.toISOString() ?? null),
  });
  return connectionRow.parse(row);
}

/** The authorization version of a seeded Connection. */
export function authorizationOf(accountId: string, provider: ProviderId) {
  return db
    .getTable("connections")
    .find((row) => row.account_id === accountId && row.provider === provider)
    ?.authorization_version;
}

const TEST_BROWSER_KEY = "browser-key-1";

/** A pending authorization that the test browser started. */
export function seedOAuthState(
  accountId: string | null,
  overrides: { state?: string; expiresAt?: Date; provider?: string } = {},
) {
  return db.insert("oauth_states", {
    state: overrides.state ?? "state-abc",
    account_id: accountId,
    provider: overrides.provider ?? "trakt",
    code_verifier: "verifier-xyz",
    browser_key_hash: createHash("sha256")
      .update(TEST_BROWSER_KEY)
      .digest("base64url"),
    expires_at: (
      overrides.expiresAt ?? new Date(Date.now() + 10 * 60_000)
    ).toISOString(),
  });
}

/** The configure page completing that authorization. */
export function completeOAuthBody(body: Record<string, unknown> = {}) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      state: "state-abc",
      code: "code-1",
      browserKey: TEST_BROWSER_KEY,
      ...body,
    }),
  };
}

export function movie(id: string, overrides: Partial<StremioMeta> = {}) {
  const meta: StremioMeta = {
    id,
    type: "movie",
    name: `Movie ${id}`,
    poster: null,
    posterShape: "poster",
    genres: [],
    description: "",
    ...overrides,
  };
  return meta;
}
