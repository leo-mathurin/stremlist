import { deflateSync } from "node:zlib";

/** Stremio's `watched` field for these episodes of season 1 of `show`. */
export function watchedField(show: string, watched: number[]) {
  let bits = 0;
  for (const n of watched) bits |= 1 << (n - 1);
  const last = Math.max(...watched);
  return `${show}:1:${last}:${last}:${deflateSync(Buffer.from([bits])).toString("base64")}`;
}
