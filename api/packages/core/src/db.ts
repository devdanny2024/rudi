import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;
export type Migration = { id: string; sql: string };

export const now = () => Date.now();

export function openDb(file: string): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

export function migrate(db: DB, migrations: Migration[]) {
  db.exec("create table if not exists _migrations (id text primary key, applied_at integer not null)");
  const done = new Set((db.prepare("select id from _migrations").all() as { id: string }[]).map((r) => r.id));
  for (const m of migrations) {
    if (done.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare("insert into _migrations (id, applied_at) values (?, ?)").run(m.id, now());
    })();
  }
}

/** Run `fn` atomically. Nested calls become savepoints, so helpers can call each other freely. */
export const tx = <T>(db: DB, fn: () => T): T => db.transaction(fn)();

export const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
