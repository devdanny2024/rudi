import { acceptable, sleep } from './common.js';

/**
 * Self-hosted SearXNG (env SEARXNG_URL), JSON API: GET /search?q=...&format=json.
 * Polite: at most one query every SEARXNG_DELAY_MS (default 10 s) and SEARCH_DAILY_QUERIES per day (default 150).
 * The "search" is only used to discover business sites; every site is then crawled under the usual rules.
 */
export function searxng({ queries, state, fetchImpl = fetch, now = () => Date.now() }) {
  const base = (process.env.SEARXNG_URL || '').replace(/\/+$/, '');
  const delay = Number(process.env.SEARXNG_DELAY_MS || 10000);
  const budget = Number(process.env.SEARCH_DAILY_QUERIES || 150);
  return {
    name: 'searxng',
    available: () => !!base,
    async discover(unit, { max, day }) {
      const used = state.queriesDay === day ? state.queriesUsed || 0 : 0;
      state.queriesDay = day; state.queriesUsed = used;
      const list = queries[unit.segment] || [];
      const out = [];
      const perUnit = Math.min(2, list.length);
      for (let k = 0; k < perUnit && out.length < max; k++) {
        if (state.queriesUsed >= budget) { console.log('[searxng] daily query budget used up'); break; }
        const cursor = (state.queryCursor?.[unit.key] ?? 0);
        state.queryCursor = { ...(state.queryCursor || {}), [unit.key]: cursor + 1 };
        const q = list[cursor % list.length].replace('{city}', unit.city).replace('{country}', unit.country);
        state.queriesUsed++;
        try {
          if (state.lastQueryAt && now() - state.lastQueryAt < delay) await sleep(delay - (now() - state.lastQueryAt));
          state.lastQueryAt = now();
          const r = await fetchImpl(`${base}/search?q=${encodeURIComponent(q)}&format=json&language=en`, { headers: { accept: 'application/json', 'user-agent': 'RudiResearchBot/1.0' }, signal: AbortSignal.timeout(30000) });
          if (!r.ok) { console.log(`[searxng] ${r.status} for "${q}"`); continue; }
          const data = await r.json();
          for (const hit of data.results || []) {
            const a = acceptable(hit.url, unit.country);
            if (a && !out.some(o => o.site.url === a.url)) out.push({ site: a, query: q });
          }
        } catch (e) { console.log('[searxng] failed:', String(e.message || e).slice(0, 80)); }
      }
      return out.slice(0, max);
    },
  };
}
