const encoder = new TextEncoder();

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(digest);
}

/**
 * Verifies the `Authorization: Bearer <token>` header against the configured
 * Worker secret using SHA-256 + constant-time byte comparison.
 */
export async function verifyBearerToken(
  authorization: string | null,
  expectedToken: string | undefined,
) {
  const expected = expectedToken?.trim();
  if (!expected) return "unconfigured" as const;
  if (!authorization) return "unauthorized" as const;
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) return "unauthorized" as const;
  const provided = authorization.slice(prefix.length).trim();
  if (!provided) return "unauthorized" as const;

  const [expectedHash, providedHash] = await Promise.all([
    sha256(expected),
    sha256(provided),
  ]);
  let diff = 0;
  for (let index = 0; index < expectedHash.length; index++) {
    diff |= expectedHash[index] ^ providedHash[index];
  }
  return diff === 0 ? ("ok" as const) : ("unauthorized" as const);
}
