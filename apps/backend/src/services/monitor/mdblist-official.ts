import { readMdblistOfficialCount } from "../../providers/mdblist";
import type { ConnectionAccess } from "../../providers/types";

const OFFICIAL_PREFIX = "official/";
const MIN_MATCH_SHARE = 0.8;

/**
 * A sparse MDBList official chart is valid when MDBList's own chart metadata
 * reports a matching item count (e.g. a dynamic chart that shrank upstream).
 */
export async function mdblistOfficialMismatch(
  ref: string,
  entries: number,
  min: number,
  connection: ConnectionAccess,
) {
  if (entries === 0) return `0 entries, expected at least ${min}`;
  if (!ref.startsWith(OFFICIAL_PREFIX))
    return `${entries} entries, expected at least ${min}`;
  const slug = ref.slice(OFFICIAL_PREFIX.length);
  const reported = await readMdblistOfficialCount(connection, slug);
  if (reported === null || reported === 0)
    return `${entries} entries, expected at least ${min}`;
  if (entries >= reported * MIN_MATCH_SHARE) return null;
  return `${entries} entries, MDBList reports ${reported}`;
}
