import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { audit } from "./audit.js";
import { hashPassword, open, randomCode, randomId, randomToken, seal, sha256, verifyDummy, verifyPassword } from "./crypto.js";
import { now, tx, type DB } from "./db.js";
import { ApiError, badRequest, conflict, forbidden, tooMany, unauthorized } from "./errors.js";
import { body, type AppEnv, type AuthUser } from "./http.js";
import { sendMail } from "./mail.js";
import { blockedFor, clientIp, hit, resetLimit } from "./ratelimit.js";
import { newTotpSecret, otpauthUrl, verifyTotp } from "./totp.js";
import type { Hono } from "hono";

const SESSION_MS = 30 * 24 * 3600_000;
const CODE_MS = 15 * 60_000;
const MAX_CODE_ATTEMPTS = 5;

type UserRow = {
  id: string; email: string; name: string; phone: string | null; password_hash: string; role: string; status: string;
  email_verified_at: number | null; totp_secret: string | null; totp_enabled: number; failed_logins: number; locked_until: number | null;
};

export const publicUser = (u: UserRow): AuthUser => ({
  id: u.id, email: u.email, name: u.name, phone: u.phone, role: u.role, status: u.status,
  emailVerified: !!u.email_verified_at, totpEnabled: !!u.totp_enabled,
});

export const getUser = (db: DB, id: string) => db.prepare("select * from users where id = ?").get(id) as UserRow | undefined;

export function createSession(db: DB, userId: string, ctx: { ua?: string | null; ip?: string }) {
  const token = randomToken();
  db.prepare("insert into sessions (token_hash, user_id, created_at, expires_at, user_agent, ip) values (?, ?, ?, ?, ?, ?)")
    .run(sha256(token), userId, now(), now() + SESSION_MS, ctx.ua?.slice(0, 200) ?? null, ctx.ip ?? null);
  return token;
}

// ---------- middleware

export function authMiddleware(db: DB) {
  const lookup = db.prepare(
    `select u.*, s.token_hash, s.last_used_at from sessions s join users u on u.id = s.user_id
      where s.token_hash = ? and s.expires_at > ?`,
  );
  const touch = db.prepare("update sessions set last_used_at = ? where token_hash = ?");

  const resolve = (header: string | undefined): AuthUser | null => {
    const token = header?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return null;
    const row = lookup.get(sha256(token), now()) as (UserRow & { token_hash: string; last_used_at: number | null }) | undefined;
    if (!row || row.status !== "active") return null;
    if (!row.last_used_at || now() - row.last_used_at > 300_000) touch.run(now(), row.token_hash);
    return publicUser(row);
  };

  const optional: MiddlewareHandler<AppEnv> = async (c, next) => {
    const u = resolve(c.req.header("authorization"));
    if (u) c.set("user", u);
    await next();
  };
  const required: MiddlewareHandler<AppEnv> = async (c, next) => {
    const u = resolve(c.req.header("authorization"));
    if (!u) throw unauthorized();
    c.set("user", u);
    await next();
  };
  const role = (...roles: string[]): MiddlewareHandler<AppEnv> => async (c, next) => {
    const u = resolve(c.req.header("authorization"));
    if (!u) throw unauthorized();
    if (!roles.includes(u.role)) throw forbidden("Staff only.");
    c.set("user", u);
    await next();
  };
  /** For money-moving actions: the email must be verified first. */
  const verified: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (!c.get("user").emailVerified) throw forbidden("Verify your email first.", "email_unverified");
    await next();
  };
  return { optional, required, role, verified };
}

// ---------- codes (email verification, password reset)

async function issueCode(db: DB, user: { id: string; email: string }, purpose: "verify" | "reset", appName: string) {
  const code = randomCode();
  tx(db, () => {
    db.prepare("update auth_codes set used_at = ? where user_id = ? and purpose = ? and used_at is null").run(now(), user.id, purpose);
    db.prepare("insert into auth_codes (id, user_id, purpose, code_hash, expires_at, created_at) values (?, ?, ?, ?, ?, ?)")
      .run(randomId("cod"), user.id, purpose, sha256(`${user.id}:${purpose}:${code}`), now() + CODE_MS, now());
  });
  await sendMail(purpose === "verify"
    ? { to: user.email, subject: `Your ${appName} verification code`, text: `Your ${appName} verification code is ${code}. It expires in 15 minutes. If you didn't sign up, ignore this email.` }
    : { to: user.email, subject: `Reset your ${appName} password`, text: `Use code ${code} to reset your ${appName} password. It expires in 15 minutes. If you didn't ask for this, ignore this email and your password stays as it is.` });
}

/** Constant attempts budget per code, so a 6-digit code can't be brute-forced. */
function consumeCode(db: DB, userId: string, purpose: "verify" | "reset", code: string): boolean {
  return tx(db, () => {
    const row = db.prepare("select * from auth_codes where user_id = ? and purpose = ? and used_at is null order by created_at desc limit 1").get(userId, purpose) as
      { id: string; code_hash: string; attempts: number; expires_at: number } | undefined;
    if (!row || row.expires_at < now() || row.attempts >= MAX_CODE_ATTEMPTS) return false;
    if (sha256(`${userId}:${purpose}:${code}`) !== row.code_hash) {
      db.prepare("update auth_codes set attempts = attempts + 1 where id = ?").run(row.id);
      return false;
    }
    db.prepare("update auth_codes set used_at = ? where id = ?").run(now(), row.id);
    return true;
  });
}

const COMMON = new Set(["password", "12345678", "123456789", "qwertyuiop", "11111111", "password1", "iloveyou1"]);
const password = z.string().min(8, "use at least 8 characters").max(200).refine((p) => !COMMON.has(p.toLowerCase()), "that password is too common");
const email = z.string().trim().toLowerCase().email().max(200);
const phone = z.string().trim().regex(/^\+?[0-9 ]{10,16}$/, "enter a valid phone number").optional();

export type AuthOptions = {
  appName: string;
  /** Called inside the signup transaction (create wallet rows, apply a referral code...). */
  onSignup?: (db: DB, user: AuthUser, extra: Record<string, unknown>) => void;
};

export function authRoutes(app: Hono<AppEnv>, db: DB, opts: AuthOptions) {
  const { required } = authMiddleware(db);
  const appName = opts.appName;

  app.post("/auth/signup", async (c) => {
    const ip = clientIp(c.req.raw.headers);
    const rl = hit(`signup:${ip}`, 10, 3600_000);
    if (!rl.ok) throw tooMany(rl.retryAfter);
    const input = await body(c, z.object({ email, password, name: z.string().trim().min(2).max(80), phone, referral: z.string().trim().max(40).optional() }).passthrough());

    if (db.prepare("select 1 from users where email = ?").get(input.email)) throw conflict("An account with this email already exists.", "email_taken");
    const id = randomId("usr");
    const user = tx(db, () => {
      db.prepare("insert into users (id, email, name, phone, password_hash, created_at) values (?, ?, ?, ?, ?, ?)")
        .run(id, input.email, input.name, input.phone ?? null, hashPassword(input.password), now());
      const row = getUser(db, id)!;
      opts.onSignup?.(db, publicUser(row), input);
      return row;
    });
    await issueCode(db, user, "verify", appName);
    const token = createSession(db, id, { ua: c.req.header("user-agent"), ip });
    return c.json({ token, user: publicUser(user) }, 201);
  });

  app.post("/auth/login", async (c) => {
    const ip = clientIp(c.req.raw.headers);
    const input = await body(c, z.object({ email, password: z.string().max(200), code: z.string().optional() }));
    // Only failures count, so a customer who logs in correctly all day never trips this.
    const lk = `login:${ip}:${input.email}`;
    const wait = blockedFor(lk, 10);
    if (wait) throw tooMany(wait);
    const fail = (): never => { hit(lk, 10, 15 * 60_000); throw unauthorized("Wrong email or password."); };

    const u = db.prepare("select * from users where email = ?").get(input.email) as UserRow | undefined;
    if (!u) { verifyDummy(input.password); return fail(); }
    if (u.locked_until && u.locked_until > now()) throw new ApiError(423, "locked", "Too many failed attempts. Try again in a few minutes.");
    if (!verifyPassword(input.password, u.password_hash)) {
      const fails = u.failed_logins + 1;
      db.prepare("update users set failed_logins = ?, locked_until = ? where id = ?").run(fails >= 5 ? 0 : fails, fails >= 5 ? now() + 15 * 60_000 : null, u.id);
      return fail();
    }
    if (u.status !== "active") throw forbidden("This account is suspended. Contact support.", "suspended");
    if (u.totp_enabled) {
      if (!input.code) throw new ApiError(401, "2fa_required", "Enter your 2FA code.");
      if (!verifyTotp(open(u.totp_secret!), input.code)) throw new ApiError(401, "2fa_invalid", "That 2FA code is wrong or expired.");
    }
    db.prepare("update users set failed_logins = 0, locked_until = null, last_login_at = ? where id = ?").run(now(), u.id);
    resetLimit(lk);
    const token = createSession(db, u.id, { ua: c.req.header("user-agent"), ip });
    return c.json({ token, user: publicUser(u) });
  });

  app.post("/auth/logout", required, (c) => {
    const token = c.req.header("authorization")!.replace(/^Bearer /i, "");
    db.prepare("delete from sessions where token_hash = ?").run(sha256(token));
    return c.json({ ok: true });
  });

  app.get("/auth/me", required, (c) => {
    const u = c.get("user");
    const unread = (db.prepare("select count(*) n from notifications where user_id = ? and read_at is null").get(u.id) as { n: number }).n;
    return c.json({ user: u, unreadNotifications: unread });
  });

  app.patch("/auth/profile", required, async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ name: z.string().trim().min(2).max(80).optional(), phone }));
    db.prepare("update users set name = coalesce(?, name), phone = coalesce(?, phone) where id = ?").run(input.name ?? null, input.phone ?? null, u.id);
    return c.json({ user: publicUser(getUser(db, u.id)!) });
  });

  app.post("/auth/verify-email", required, async (c) => {
    const u = c.get("user");
    const { code } = await body(c, z.object({ code: z.string().regex(/^\d{6}$/) }));
    if (u.emailVerified) return c.json({ ok: true });
    if (!consumeCode(db, u.id, "verify", code)) throw badRequest("That code is wrong or has expired.", "bad_code");
    db.prepare("update users set email_verified_at = ? where id = ?").run(now(), u.id);
    return c.json({ ok: true });
  });

  app.post("/auth/resend-code", required, async (c) => {
    const u = c.get("user");
    if (u.emailVerified) return c.json({ ok: true });
    const rl = hit(`resend:${u.id}`, 3, 10 * 60_000);
    if (!rl.ok) throw tooMany(rl.retryAfter);
    await issueCode(db, u, "verify", appName);
    return c.json({ ok: true });
  });

  // Always answers the same, so it can't be used to discover which emails have accounts.
  app.post("/auth/forgot", async (c) => {
    const input = await body(c, z.object({ email }));
    const rl = hit(`forgot:${clientIp(c.req.raw.headers)}:${input.email}`, 5, 3600_000);
    if (!rl.ok) throw tooMany(rl.retryAfter);
    const u = db.prepare("select * from users where email = ? and status = 'active'").get(input.email) as UserRow | undefined;
    if (u) await issueCode(db, u, "reset", appName);
    return c.json({ ok: true });
  });

  app.post("/auth/reset", async (c) => {
    const input = await body(c, z.object({ email, code: z.string().regex(/^\d{6}$/), password }));
    const u = db.prepare("select * from users where email = ?").get(input.email) as UserRow | undefined;
    if (!u || !consumeCode(db, u.id, "reset", input.code)) throw badRequest("That code is wrong or has expired.", "bad_code");
    tx(db, () => {
      db.prepare("update users set password_hash = ?, failed_logins = 0, locked_until = null, email_verified_at = coalesce(email_verified_at, ?) where id = ?").run(hashPassword(input.password), now(), u.id);
      db.prepare("delete from sessions where user_id = ?").run(u.id); // log out everywhere
    });
    audit(db, u.id, "auth.password_reset", u.id);
    return c.json({ ok: true });
  });

  app.post("/auth/password", required, async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ current: z.string().max(200), next: password }));
    const row = getUser(db, u.id)!;
    if (!verifyPassword(input.current, row.password_hash)) throw forbidden("Your current password is wrong.", "bad_password");
    const keep = sha256(c.req.header("authorization")!.replace(/^Bearer /i, ""));
    tx(db, () => {
      db.prepare("update users set password_hash = ? where id = ?").run(hashPassword(input.next), u.id);
      db.prepare("delete from sessions where user_id = ? and token_hash != ?").run(u.id, keep);
    });
    audit(db, u.id, "auth.password_change", u.id);
    return c.json({ ok: true });
  });

  // ---- two-factor (TOTP)

  app.post("/auth/2fa/setup", required, (c) => {
    const u = c.get("user");
    if (u.totpEnabled) throw conflict("2FA is already on.");
    const secret = newTotpSecret();
    db.prepare("update users set totp_secret = ? where id = ?").run(seal(secret), u.id);
    return c.json({ secret, otpauthUrl: otpauthUrl(appName, u.email, secret) });
  });

  app.post("/auth/2fa/enable", required, async (c) => {
    const u = c.get("user");
    const { code } = await body(c, z.object({ code: z.string().regex(/^\d{6}$/) }));
    const row = getUser(db, u.id)!;
    if (!row.totp_secret) throw badRequest("Start 2FA setup first.");
    if (!verifyTotp(open(row.totp_secret), code)) throw badRequest("That code is wrong. Check your authenticator app's clock.", "bad_code");
    db.prepare("update users set totp_enabled = 1 where id = ?").run(u.id);
    audit(db, u.id, "auth.2fa_enabled", u.id);
    return c.json({ ok: true });
  });

  app.post("/auth/2fa/disable", required, async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ password: z.string().max(200), code: z.string().regex(/^\d{6}$/) }));
    const row = getUser(db, u.id)!;
    if (!verifyPassword(input.password, row.password_hash)) throw forbidden("Your password is wrong.", "bad_password");
    if (!row.totp_secret || !verifyTotp(open(row.totp_secret), input.code)) throw badRequest("That code is wrong.", "bad_code");
    db.prepare("update users set totp_enabled = 0, totp_secret = null where id = ?").run(u.id);
    audit(db, u.id, "auth.2fa_disabled", u.id);
    return c.json({ ok: true });
  });

  // ---- notifications

  app.get("/notifications", required, (c) => {
    const rows = db.prepare("select id, kind, title, body, data, read_at, created_at from notifications where user_id = ? order by created_at desc limit 50").all(c.get("user").id) as
      { id: string; kind: string; title: string; body: string | null; data: string | null; read_at: number | null; created_at: number }[];
    return c.json({ notifications: rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, data: r.data ? JSON.parse(r.data) : null, read: !!r.read_at, at: r.created_at })) });
  });

  app.post("/notifications/read", required, (c) => {
    db.prepare("update notifications set read_at = ? where user_id = ? and read_at is null").run(now(), c.get("user").id);
    return c.json({ ok: true });
  });
}

/** Create (or promote) a staff account from environment settings at boot. Returns the password only when it generated one. */
export function ensureAdmin(db: DB, emailAddr: string, pw?: string): { created: boolean; generatedPassword?: string } {
  const existing = db.prepare("select id, role from users where email = ?").get(emailAddr) as { id: string; role: string } | undefined;
  if (existing) {
    if (existing.role !== "admin") db.prepare("update users set role = 'admin' where id = ?").run(existing.id);
    return { created: false };
  }
  const generated = pw ? undefined : randomToken().slice(0, 18);
  db.prepare("insert into users (id, email, name, password_hash, role, email_verified_at, created_at) values (?, ?, 'Admin', ?, 'admin', ?, ?)")
    .run(randomId("usr"), emailAddr, hashPassword(pw ?? generated!), now(), now());
  return { created: true, generatedPassword: generated };
}
