import type { Hono } from "hono";
import { z } from "zod";
import { audit } from "./audit.js";
import { authMiddleware } from "./auth.js";
import { tx, type DB } from "./db.js";
import { forbidden, notFound } from "./errors.js";
import { query, type AppEnv } from "./http.js";

/** Staff user management shared by every product: search, suspend, reinstate. */
export function adminUserRoutes(app: Hono<AppEnv>, db: DB) {
  const { role } = authMiddleware(db);

  app.get("/admin/users", role("admin"), (c) => {
    const { q } = query(c, z.object({ q: z.string().trim().max(80).optional() }));
    const like = q ? `%${q.replace(/[%_]/g, "")}%` : null;
    const rows = db.prepare("select id, email, name, phone, role, status, email_verified_at as emailVerifiedAt, created_at as createdAt from users where (? is null or email like ? or name like ?) order by created_at desc limit 50").all(like, like, like);
    return c.json({ users: rows });
  });

  app.post("/admin/users/:id/:action{suspend|unsuspend}", role("admin"), (c) => {
    const id = c.req.param("id");
    const suspend = c.req.param("action") === "suspend";
    const u = db.prepare("select role from users where id = ?").get(id) as { role: string } | undefined;
    if (!u) throw notFound();
    if (u.role === "admin") throw forbidden("Staff accounts can't be suspended here.");
    tx(db, () => {
      db.prepare("update users set status = ? where id = ?").run(suspend ? "suspended" : "active", id);
      if (suspend) db.prepare("delete from sessions where user_id = ?").run(id); // sign them out immediately
    });
    audit(db, c.get("user").id, suspend ? "user.suspend" : "user.unsuspend", id);
    return c.json({ ok: true });
  });
}
