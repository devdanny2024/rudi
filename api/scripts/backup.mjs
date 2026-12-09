// Consistent copies of the live SQLite databases (safe while the API is running). Keeps the newest 28 per app.
// Run from cron: node scripts/backup.mjs /root/platform [app ...]   (default: nexivo halvex sleeve)
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const root = process.argv[2] ?? "/root/platform";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const apps = process.argv.slice(3).length ? process.argv.slice(3) : ["nexivo", "halvex", "sleeve"];
for (const app of apps) {
  const src = path.join(root, app, "data", `${app}.db`);
  if (!fs.existsSync(src)) continue;
  const dir = path.join(root, "backups", app);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = path.join(dir, `${app}-${stamp}.db`);
  const db = new Database(src, { readonly: true });
  await db.backup(out);
  db.close();
  fs.chmodSync(out, 0o600);
  const old = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort().slice(0, -28);
  for (const f of old) fs.rmSync(path.join(dir, f));
  console.log(`${new Date().toISOString()} backed up ${app} (${fs.statSync(out).size} bytes), kept ${Math.min(28, fs.readdirSync(dir).length)}`);
}
