import {
  IMDB_LS_ID_SOURCE,
  IMDB_P_HANDLE_SOURCE,
} from "@stremlist/shared/constants";

const ENCODED_CHARACTER = /%(?:25)*([2-7][0-9A-F])/gi;
const PLAIN_CHARACTER = /^[\w.-]$/;

const ACCOUNT_ID = /sl_[0-9A-Z]+/gi;
const LEGACY_FIRST_SEGMENT = /(?<=^--> \S+ \/)ur[0-9A-Z]+(?![\w.-])/i;
const LEGACY_ALIAS = new RegExp(
  String.raw`(?:(?<![\w.-])|(?<=%(?:25)*[0-9A-F]{2}))(?:ur\d[0-9A-Z]*|${IMDB_P_HANDLE_SOURCE}|${IMDB_LS_ID_SOURCE})(?![\w.-])`,
  "gi",
);

const OAUTH_QUERY = /(\/oauth\/[^\s?]+)\?\S*/g;

function redactCredentials(line: string) {
  return line
    .replace(ENCODED_CHARACTER, (encoded, hex: string) => {
      const character = String.fromCharCode(Number.parseInt(hex, 16));
      return PLAIN_CHARACTER.test(character) ? character : encoded;
    })
    .replace(OAUTH_QUERY, "$1?[redacted]")
    .replace(ACCOUNT_ID, "[redacted]")
    .replace(LEGACY_FIRST_SEGMENT, "[redacted]")
    .replace(LEGACY_ALIAS, "[redacted]");
}

/**
 * Prints one line per request, when it finishes. An Addon URL key gives access
 * to its Account, so it is masked in every form: encoded, cut, or nested in an
 * install link. Outside the first path segment, a legacy `ur` key needs a
 * digit after `ur`, so that the words of a search stay readable.
 */
export function logRequest(message: string) {
  if (message.startsWith("<--")) return;
  console.log(redactCredentials(message));
}
