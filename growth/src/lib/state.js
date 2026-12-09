import fs from 'node:fs';
import path from 'node:path';

export const stateDir = root => path.join(root, 'state');

export function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data));
  fs.renameSync(file + '.tmp', file);
}
export const today = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10); // Lagos day
