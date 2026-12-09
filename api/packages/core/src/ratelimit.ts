import { timingSafeEqual } from "node:crypto";

type Bucket = { count: number; reset: number };
const store = new Map<string, Bucket>();
let lastSweep = 0;

function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [k, b] of store) if (b.reset <= now) store.delete(k);
}

/** Fixed-window counter. In-memory: right for the single-instance VPS deployment. */
export function hit(key: string, limit: number, windowMs: number) {
  const now = Date.now();
  sweep(now);
  let b = store.get(key);
  if (!b || b.reset <= now) store.set(key, (b = { count: 0, reset: now + windowMs }));
  b.count++;
  return { ok: b.count <= limit, retryAfter: Math.max(1, Math.ceil((b.reset - now) / 1000)) };
}

/** Seconds until `key` may try again if it already used up `limit` hits in the window, else 0. Doesn't count a hit. */
export function blockedFor(key: string, limit: number) {
  const b = store.get(key);
  return b && b.reset > Date.now() && b.count >= limit ? Math.max(1, Math.ceil((b.reset - Date.now()) / 1000)) : 0;
}

export const resetLimit = (key: string) => void store.delete(key);
export const resetAllLimits = () => store.clear();

/**
 * Who is really asking. Behind Caddy the last X-Forwarded-For entry is the address Caddy itself saw, so it can't be faked.
 * Our own websites sit in front of the API (Vercel), so they pass the visitor's address in x-client-ip, proven by a shared
 * secret; without that proof the header is ignored.
 */
export function clientIp(h: Headers) {
  const secret = process.env.TRUSTED_PROXY_SECRET;
  const given = h.get("x-proxy-secret");
  if (secret && given && given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    const ip = h.get("x-client-ip")?.trim();
    if (ip) return ip;
  }
  const parts = (h.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return parts.at(-1) || h.get("x-real-ip") || "unknown";
}
