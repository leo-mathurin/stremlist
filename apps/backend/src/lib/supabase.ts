import { timeCatalogCall } from "./catalog-timing";
import type { Database } from "@stremlist/shared/database";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceRoleKey) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables",
  );
}

export const supabase = createClient<Database>(
  supabaseUrl,
  supabaseServiceRoleKey,
  {
    global: {
      fetch: Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) =>
          timeCatalogCall("supabase", () => fetch(input, init)),
        { preconnect: fetch.preconnect },
      ),
    },
  },
);

/** Attach the HTTP status returned by Supabase so callers can detect gateway errors. */
export function supabaseError<T extends object>(error: T, status?: number) {
  return status !== undefined
    ? Object.assign(error, { httpStatus: status })
    : error;
}
