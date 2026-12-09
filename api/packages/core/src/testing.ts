import { coreMigrations } from "./migrations.js";
import { migrate, openDb, type DB, type Migration } from "./db.js";
import { captureMail } from "./mail.js";
import { resetAllLimits } from "./ratelimit.js";
import type { Hono } from "hono";
import type { AppEnv } from "./http.js";

export function testDb(appMigrations: Migration[] = []): DB {
  const db = openDb(":memory:");
  migrate(db, [...coreMigrations, ...appMigrations]);
  captureMail(true);
  resetAllLimits();
  return db;
}

/** Tiny JSON client over app.request, so tests exercise the real HTTP layer without opening a port. */
export function client(app: Hono<AppEnv>) {
  const call = async (method: string, path: string, opts: { token?: string; json?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await app.request(path, {
      method,
      headers: { ...(opts.json !== undefined ? { "content-type": "application/json" } : {}), ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
    });
    const text = await res.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* html or empty */ }
    return { status: res.status, data, res };
  };
  return {
    get: (p: string, token?: string) => call("GET", p, { token }),
    post: (p: string, json?: unknown, token?: string, headers?: Record<string, string>) => call("POST", p, { token, json: json ?? {}, headers }),
    patch: (p: string, json: unknown, token?: string) => call("PATCH", p, { token, json }),
    put: (p: string, json: unknown, token?: string) => call("PUT", p, { token, json }),
    del: (p: string, token?: string) => call("DELETE", p, { token }),
    /** Any method, optional body: for verbs the shortcuts above don't cover (e.g. DELETE with a JSON body). */
    call: (method: string, p: string, json?: unknown, token?: string) => call(method, p, { token, json }),
  };
}
