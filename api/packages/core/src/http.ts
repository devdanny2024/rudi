import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import type { ZodTypeAny, z } from "zod";
import { ZodError } from "zod";
import { env, isProd } from "./config.js";
import { ApiError, parse, validationError } from "./errors.js";
import { randomId } from "./crypto.js";

export type AuthUser = {
  id: string; email: string; name: string; phone: string | null;
  role: string; status: string; emailVerified: boolean; totpEnabled: boolean;
};
export type AppEnv = { Variables: { user: AuthUser; reqId: string } };

export function createApp(opts: { maxBody?: number; /** paths (prefixes) that take large bodies and enforce their own limit, e.g. photo uploads */ bigBodyPaths?: string[] } = {}) {
  const app = new Hono<AppEnv>();
  const allowed = env("CORS_ORIGINS").split(",").map((s) => s.trim()).filter(Boolean);

  app.use(async (c, next) => {
    c.set("reqId", randomId("req"));
    await next();
    c.header("x-request-id", c.get("reqId"));
  });
  app.use(secureHeaders());
  app.use(cors({
    origin: (o) => (allowed.includes(o) || (!isProd() && !allowed.length) ? o : null),
    allowHeaders: ["authorization", "content-type"],
    allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    maxAge: 600,
  }));
  const limit = bodyLimit({ maxSize: opts.maxBody ?? 1_000_000, onError: (c) => c.json({ error: { code: "too_large", message: "Request body too large." } }, 413) });
  app.use((c, next) => (opts.bigBodyPaths?.some((p) => c.req.path.startsWith(p)) ? next() : limit(c, next)));

  app.onError((e, c) => {
    if (e instanceof ApiError) {
      if (e.code === "rate_limited") c.header("retry-after", String((e.details as { retryAfter: number }).retryAfter));
      return c.json({ error: { code: e.code, message: e.message, details: e.details } }, e.status as 400);
    }
    if (e instanceof ZodError) {
      const v = validationError(e);
      return c.json({ error: { code: v.code, message: v.message, details: v.details } }, 400);
    }
    console.error(`[${c.get("reqId")}] ${c.req.method} ${c.req.path}`, e);
    return c.json({ error: { code: "internal", message: "Something went wrong on our side.", requestId: c.get("reqId") } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: "No such endpoint." } }, 404));
  app.get("/health", (c) => c.json({ ok: true }));
  return app;
}

/** Parse and validate a JSON body. */
export async function body<S extends ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  return parse(schema, await c.req.json().catch(() => ({})));
}

export const query = <S extends ZodTypeAny>(c: Context, schema: S): z.infer<S> => parse(schema, c.req.query());
