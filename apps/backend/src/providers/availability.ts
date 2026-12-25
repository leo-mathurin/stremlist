import type { ProviderId } from "@stremlist/shared/providers";
import { PROVIDER_IDS } from "@stremlist/shared/providers";
import { isProviderEnabled } from "./kill-switch";
import { letterboxdReadStatus } from "./letterboxd-gate";

/**
 * Whether Stremlist currently reads this Provider (its Availability). A
 * Provider is unavailable when an operator turns it off with the kill switch,
 * or when it refuses Stremlist's reads (Letterboxd's automatic halt). The user
 * sees one label for both; the cause stays in the logs and the alerts.
 */
export async function isProviderAvailable(id: ProviderId) {
  if (!isProviderEnabled(id)) return false;
  if (id === "letterboxd") return !(await letterboxdReadStatus())?.halted;
  return true;
}

/**
 * The Availability of every Provider. `confirmed` is false when Letterboxd's
 * gate could not be read: it then counts as available, but only for now.
 */
export async function providerAvailability() {
  const letterboxd = isProviderEnabled("letterboxd")
    ? await letterboxdReadStatus()
    : undefined;
  return {
    available: new Set(
      PROVIDER_IDS.filter(
        (id) =>
          isProviderEnabled(id) && !(id === "letterboxd" && letterboxd?.halted),
      ),
    ),
    confirmed: letterboxd !== null,
  };
}

/** Check both reasons to skip a probe with one snapshot of the gate. */
export async function monitorBlocker(id: ProviderId) {
  const unavailable = {
    unavailable: true,
    error: `${id} is unavailable (turned off or halted)`,
  };
  if (!isProviderEnabled(id)) return unavailable;
  if (id !== "letterboxd") return null;
  const status = await letterboxdReadStatus();
  if (status?.refusesReads) return unavailable;
  if (status && status.slow_ms >= 30 * 60_000)
    return {
      unavailable: false,
      error: `letterboxd has run at ${status.rate} requests/s, below half of LETTERBOXD_MAX_RPS, for 30 minutes`,
    };
  return null;
}
