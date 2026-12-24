const warmed = new Map<string, number>();
const keepWarm = process.env.VOICE_WARM_CONNECTIONS !== "0";

// Prime Bun's fetch connection pool without uploading text or using API credits.
export function warm(origin: string) {
  const now = performance.now();
  if (!keepWarm || now - (warmed.get(origin) ?? -Infinity) < 10000) return;
  warmed.set(origin, now);
  try {
    fetch.preconnect(origin);
  } catch {
    // Some Bun builds reject valid HTTPS origins. A credentials-free HEAD
    // can establish a pooled connection even if the root returns 401/404.
    void fetch(origin + "/", {method: "HEAD", keepalive: true, redirect: "manual",
      signal: AbortSignal.timeout(4000)}).then(response => response.body?.cancel())
      .catch(() => {}); // Warming must never block the actual request.
  }
}

export async function post(url: string, authorization: string, body: object, signal: AbortSignal) {
  const {origin, host} = new URL(url);
  const started = performance.now();
  const previous = warmed.get(origin);
  const response = await fetch(url, {
    method: "POST", keepalive: keepWarm,
    signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
    headers: {Authorization: authorization, "Content-Type": "application/json"},
    body: JSON.stringify(body),
  });
  console.log("\n" + host, "headers", Math.round(performance.now() - started), "ms",
    previous === undefined ? "no preconnect" : "preconnect requested " + Math.round(started - previous) + " ms earlier");
  if (!response.ok || !response.body) throw new Error(host + " HTTP " + response.status);
  return response.body;
}
