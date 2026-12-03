import { z } from "zod";
import { providerFetch } from "../http";

const API = "https://plex.tv/api/v2";
const grant = z.object({ clientId: z.uuid(), token: z.string().min(1) });
const pin = z.object({
  id: z.number().int().positive(),
  code: z.string().min(1),
});

function headers(clientId: string, token?: string) {
  return {
    Accept: "application/json",
    "X-Plex-Product": "Stremlist",
    "X-Plex-Client-Identifier": clientId,
    ...(token && { "X-Plex-Token": token }),
  };
}

export function grantHeaders(stored: string) {
  const { clientId, token } = grant.parse(JSON.parse(stored));
  return headers(clientId, token);
}

export async function beginPlexGrant(callback: string) {
  const clientId = crypto.randomUUID();
  const response = await providerFetch(API + "/pins", {
    method: "POST",
    redirect: "error",
    headers: headers(clientId),
    body: new URLSearchParams({ strong: "true" }),
  });
  if (!response.ok) throw new Error("Plex could not start authorization");
  const { id, code } = pin.parse(await response.json());
  const params = new URLSearchParams({
    clientID: clientId,
    code,
    "context[device][product]": "Stremlist",
    forwardUrl: callback,
  });
  return {
    verifier: JSON.stringify({ clientId, id, code }),
    authorizeUrl: "https://app.plex.tv/auth#?" + params,
  };
}

export async function exchangePlexGrant(verifier: string) {
  const { clientId, id, code } = pin
    .extend({ clientId: z.uuid() })
    .parse(JSON.parse(verifier));
  const result = await providerFetch(API + "/pins/" + id, {
    headers: headers(clientId),
    query: { code },
    redirect: "error",
  });
  if (!result.ok) throw new Error("Plex authorization failed");
  const { authToken } = z
    .object({ authToken: z.string().min(1) })
    .parse(await result.json());
  return {
    accessToken: JSON.stringify({ clientId, token: authToken }),
    refreshToken: null,
    expiresAt: null,
    scope: null,
  };
}

export const plexAccount = {
  async fetchUsername(stored: string) {
    const response = await providerFetch(API + "/user", {
      headers: grantHeaders(stored),
      redirect: "error",
    });
    if (!response.ok) throw new Error("Plex account lookup failed");
    return z.object({ username: z.string() }).parse(await response.json())
      .username;
  },
  async revoke(stored: string) {
    const response = await providerFetch(API + "/users/signout", {
      method: "DELETE",
      headers: grantHeaders(stored),
      redirect: "error",
    });
    if (!response.ok && response.status !== 401)
      throw new Error("Plex could not revoke this device");
  },
};
