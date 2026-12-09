import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { env, isProd } from "./config.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const hmac = (key: string, s: string) => createHmac("sha256", key).update(s).digest("hex");
export const randomId = (prefix: string) => `${prefix}_${randomBytes(10).toString("base64url")}`;
export const randomToken = () => randomBytes(32).toString("base64url");
export const randomCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

export function safeEqual(a: string, b: string) {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

// ---- passwords (scrypt)

export function hashPassword(pw: string) {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(pw: string, stored: string) {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  return timingSafeEqual(expected, scryptSync(pw, Buffer.from(salt, "base64url"), expected.length));
}

let dummy: string | undefined;
/** Burned on unknown emails so login takes the same time whether or not the account exists. */
export function verifyDummy(pw: string) {
  dummy ??= hashPassword("not-a-real-password");
  verifyPassword(pw, dummy);
}

// ---- encryption at rest (account logins, gift card codes, TOTP secrets)

let warned = false;
function key(): Buffer {
  const raw = env("DATA_ENCRYPTION_KEY");
  if (raw) {
    const k = Buffer.from(raw, "base64");
    if (k.length !== 32) throw new Error("DATA_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
    return k;
  }
  if (isProd()) throw new Error("DATA_ENCRYPTION_KEY is required in production");
  if (!warned) {
    warned = true;
    console.warn("[crypto] DATA_ENCRYPTION_KEY not set: using an insecure development key");
  }
  return createHash("sha256").update("platform-api-dev-key").digest();
}

/** AES-256-GCM. Output: v1.iv.tag.ciphertext (base64url). */
export function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function open(sealed: string) {
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("bad ciphertext");
  const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}
