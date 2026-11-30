import { isProviderId } from "@stremlist/shared/providers";
import { Hono } from "hono";
import { getProvider } from "../providers/registry";
import { backendOrigin, frontendUrl } from "../lib/urls";
import { redirectUri } from "../services/oauth";

const oauth = new Hono();

const BINGERS_CLIENT_PATH = "/oauth/bingers/client.json";
const LOCAL_BACKEND = "http://localhost:7001";

oauth.get(BINGERS_CLIENT_PATH, (c) => {
  const clientId = getProvider("bingers").oauth?.clientId();
  const origin = backendOrigin(c);
  if (!clientId || clientId !== `${origin}${BINGERS_CLIENT_PATH}`) {
    return c.notFound();
  }
  const site = frontendUrl().replace(/\/+$/, "");
  c.header("Cache-Control", "public, max-age=300");
  return c.json({
    client_id: clientId,
    client_name: "Stremlist",
    logo_uri: `${site}/icon.png`,
    tos_uri: `${site}/terms`,
    redirect_uris: [
      redirectUri("bingers", origin),
      redirectUri("bingers", LOCAL_BACKEND),
    ],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: getProvider("bingers").oauth?.scopes?.join(" "),
  });
});

oauth.get("/oauth/:provider/callback", (c) => {
  const provider = c.req.param("provider");
  const { code, state, error } = c.req.query();
  const url = new URL("/configure", frontendUrl());
  if (!isProviderId(provider) || !state) {
    url.searchParams.set("connection_error", "invalid_request");
    return c.redirect(url.toString());
  }
  const answer = new URLSearchParams({ oauth: provider, state });
  if (code && !error) answer.set("code", code);
  else
    answer.set("oauth_error", error === "access_denied" ? "denied" : "failed");
  url.hash = answer.toString();
  return c.redirect(url.toString());
});

export default oauth;
