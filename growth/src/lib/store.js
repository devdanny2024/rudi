import fs from 'node:fs';
import path from 'node:path';

export const COLS = ['segment', 'country', 'name', 'company', 'role', 'email', 'phone', 'city', 'source_url', 'found_at', 'notes'];

const cell = v => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^\+?[0-9 ]+$/.test(s)) s = "'" + s; // no spreadsheet formulas from scraped text
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = leads => [COLS.join(','), ...leads.map(l => COLS.map(c => cell(l[c])).join(','))].join('\n') + '\n';

export function loadLeads(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'leads.json'), 'utf8')); } catch { return []; }
}

export function saveLeads(dir, leads) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'leads.json'), JSON.stringify(leads, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'leads.csv'), toCsv(leads));
}

/** Dedupe by email and by phone. Returns true if the lead was new. */
export class LeadIndex {
  constructor(existing = []) {
    this.leads = existing.map(l => ({ ...l, country: l.country || 'Nigeria' }));
    this.emails = new Set(existing.map(l => l.email?.toLowerCase()).filter(Boolean));
    this.phones = new Set(existing.map(l => l.phone).filter(Boolean));
  }
  has(l) { return (l.email && this.emails.has(l.email.toLowerCase())) || (l.phone && this.phones.has(l.phone)); }
  add(l) {
    if (this.has(l)) return false;
    this.leads.push(l);
    if (l.email) this.emails.add(l.email.toLowerCase());
    if (l.phone) this.phones.add(l.phone);
    return true;
  }
}
