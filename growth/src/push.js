import { COLS } from './lib/store.js';

/** POST new leads to the growth API (env GROWTH_API_URL, GROWTH_IMPORT_TOKEN). The token only allows importing leads. Never logged. */
export async function pushLeads(leads, runDate, fetchImpl = fetch) {
  const base = (process.env.GROWTH_API_URL || '').replace(/\/+$/, ''), token = process.env.GROWTH_IMPORT_TOKEN || '';
  if (!base || !token) return { pushed: false, reason: 'GROWTH_API_URL / GROWTH_IMPORT_TOKEN not set' };
  if (!leads.length) return { pushed: true, added: 0 };
  try {
    const res = await fetchImpl(base + '/admin/growth/leads/import', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ runDate, leads: leads.map(l => Object.fromEntries(COLS.map(c => [c, l[c] ?? '']))) }),
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok ? { pushed: true, ...data } : { pushed: false, reason: `API answered ${res.status}` };
  } catch (e) { return { pushed: false, reason: String(e.message || e).slice(0, 80) }; }
}
