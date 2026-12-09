import { json, now, type DB } from "./db.js";
import { randomId } from "./crypto.js";

/** Append-only record of staff and money-relevant actions. */
export function audit(db: DB, actor: string | null, action: string, target?: string | null, meta?: unknown) {
  db.prepare("insert into audit_log (at, actor, action, target, meta) values (?, ?, ?, ?, ?)").run(now(), actor, action, target ?? null, meta === undefined ? null : json(meta));
}

export function notify(db: DB, userId: string, kind: string, title: string, body?: string, data?: unknown) {
  db.prepare("insert into notifications (id, user_id, kind, title, body, data, created_at) values (?, ?, ?, ?, ?, ?, ?)")
    .run(randomId("ntf"), userId, kind, title, body ?? null, data === undefined ? null : json(data), now());
}
