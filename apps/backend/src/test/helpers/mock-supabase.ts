import { accountRpcs } from "./supabase/account-rpcs";
import { connectionRpcs } from "./supabase/connection-rpcs";
import { letterboxdGateRpcs } from "./supabase/letterboxd-gate-rpcs";
import { monitorRunRpcs } from "./supabase/monitor-run-rpcs";
import type { PostgrestRequest, RpcCall } from "./supabase/postgrest";
import { providerOutageRpcs } from "./supabase/provider-outage-rpcs";
import type { RpcArgs, RpcHandler } from "./supabase/rpc";
import { rpcError } from "./supabase/rpc";
import { sourceListRpcs } from "./supabase/source-list-rpcs";
import { db } from "./supabase/store";
import { watchRpcs } from "./supabase/watch-rpcs";

/** The in-memory tables, shared by the mock and the tests. */
export { db };

const defaultRpcHandlers = new Map<string, RpcHandler>(
  Object.entries({
    ...accountRpcs,
    ...connectionRpcs,
    ...letterboxdGateRpcs,
    ...monitorRunRpcs,
    ...providerOutageRpcs,
    ...sourceListRpcs,
    ...watchRpcs,
  }),
);

/** Per-test overrides; cleared by `resetRpc()`. */
export const rpcHandlers = new Map<string, RpcHandler>();

/** Every RPC call that the in-memory PostgREST received, in order. */
export const rpcCalls: RpcCall[] = [];

/** Every HTTP request that the in-memory PostgREST received, in order. */
export const postgrestRequests: PostgrestRequest[] = [];

export function resetRpc() {
  rpcHandlers.clear();
  rpcCalls.length = 0;
  postgrestRequests.length = 0;
}

export function callRpc(name: string, args: RpcArgs = {}) {
  const outage = db.outageError(null);
  if (outage) return Promise.resolve({ data: null, error: outage });
  const handler = rpcHandlers.get(name) ?? defaultRpcHandlers.get(name);
  if (!handler) {
    return Promise.resolve(rpcError(`mock-supabase: unknown RPC ${name}`));
  }
  return Promise.resolve(handler(args));
}

/** The calls of the RPC `name`, with their arguments. */
export function rpcCallsOf(name: string) {
  return rpcCalls.filter((call) => call.name === name).map(({ args }) => args);
}
