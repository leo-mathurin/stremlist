/** A trimmed environment variable, or undefined when it is unset or blank. */
export function envValue(name: string) {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}
