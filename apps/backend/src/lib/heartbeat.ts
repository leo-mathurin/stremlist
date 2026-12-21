export function isHeartbeatUrl(value: string) {
  try {
    const { protocol } = new URL(value.trim());
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export function heartbeatUrl(value: string) {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Heartbeat URL must use http or https");
  }
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.href;
}

/** Report one outcome without putting the secret heartbeat URL in logs. */
export async function sendHeartbeat(
  url: string,
  failures: readonly string[],
  label: string,
) {
  try {
    const target = new URL(heartbeatUrl(url));
    const signal = AbortSignal.timeout(5000);
    if (failures.length) target.pathname += "/fail";
    const response = await fetch(
      target,
      failures.length
        ? { method: "POST", body: failures.join("\n"), signal }
        : { signal },
    );
    if (!response.ok)
      console.error(
        `Better Stack rejected the ${label} heartbeat: HTTP ${response.status}`,
      );
    return response.status;
  } catch {
    console.error(`Could not deliver the ${label} heartbeat to Better Stack`);
    return null;
  }
}
