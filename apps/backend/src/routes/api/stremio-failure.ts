import {
  StremioSessionError,
  StremioUnavailableError,
} from "../../services/stremio";
import { StremioNotLinkedError } from "../../services/stremio-link";

/** Why Stremio refused a change. Logs `message` for an unexpected error. */
export function stremioFailureReason(error: unknown, message: string) {
  if (
    error instanceof StremioSessionError ||
    error instanceof StremioNotLinkedError
  ) {
    return "signed-out";
  }
  if (!(error instanceof StremioUnavailableError)) {
    console.error(message, error);
  }
  return "unavailable";
}
