import { http, HttpResponse } from "msw";
import { expect, it } from "vite-plus/test";
import { registerPlexGrant, revokePendingPlexGrants } from "../plex-grants";
import { useTestEncryptionKey } from "../../test/helpers/account.fixture";
import { db, rpcHandlers, resetRpc } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";

const server = useMswServer();

it("retains a failed Plex sign-out until a retry confirms the device is signed out", async () => {
  db.reset();
  resetRpc();
  useTestEncryptionKey();
  const token = "test-plex-device";
  await registerPlexGrant(
    JSON.stringify({ clientId: crypto.randomUUID(), token }),
  );
  const pending = db.getTable("plex_grant_revocations");
  expect(pending).toHaveLength(1);
  expect(pending[0].sealed_token).not.toContain(token);
  rpcHandlers.set("claim_plex_revocations", () => ({
    data: pending,
    error: null,
  }));
  let status = 503;
  server.use(
    http.delete("https://plex.tv/api/v2/users/signout", ({ request }) => {
      expect(request.headers.get("X-Plex-Token")).toBe(token);
      return new HttpResponse(null, { status });
    }),
  );
  await revokePendingPlexGrants();
  expect(db.getTable("plex_grant_revocations")).toHaveLength(1);
  status = 401;
  await revokePendingPlexGrants();
  expect(db.getTable("plex_grant_revocations")).toHaveLength(0);
  resetRpc();
});
