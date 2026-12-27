type StorageArea = "local" | "session";

function storageOf(area: StorageArea) {
  return area === "local" ? localStorage : sessionStorage;
}

/** A stored value, or null: also when the browser blocks storage. */
export function readStorage(area: StorageArea, key: string) {
  try {
    return storageOf(area).getItem(key);
  } catch {
    return null;
  }
}

/** Store `value`, or remove the key when it is null. Never throws. */
export function writeStorage(
  area: StorageArea,
  key: string,
  value: string | null,
) {
  try {
    if (value === null) storageOf(area).removeItem(key);
    else storageOf(area).setItem(key, value);
  } catch {}
}
