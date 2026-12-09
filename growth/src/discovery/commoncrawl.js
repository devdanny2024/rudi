import { acceptable } from './common.js';

/**
 * Common Crawl CDX index (https://index.commoncrawl.org): free, no key. Looks up captured URLs on a country's TLDs
 * whose address contains a keyword (shortlet, apartments, serviced...), and feeds the sites to the crawler.
 * The public index is slow and often answers 504, so every query has a timeout and failures are simply skipped.
 */
export function commoncrawl({ keywords, tlds, state, fetchImpl = fetch }) {
  let collection;
  const get = async (url, ms) => fetchImpl(url, { headers: { 'user-agent': 'RudiResearchBot/1.0' }, signal: AbortSignal.timeout(ms) });
  return {
    name: 'commoncrawl',
    available: () => process.env.COMMONCRAWL !== 'off',
    async discover(unit, { max }) {
      try {
        collection ??= (await (await get('https://index.commoncrawl.org/collinfo.json', 20000)).json())[0]?.id;
      } catch { console.log('[commoncrawl] collection list unavailable'); return []; }
      if (!collection) return [];
      const kws = keywords[unit.segment] || [];
      const out = [];
      const tl = tlds[unit.country] || [];
      state.ccCursor ||= {};
      for (let tries = 0; tries < 2 && out.length < max; tries++) {
        const n = state.ccCursor[unit.key] ?? 0;
        state.ccCursor[unit.key] = n + 1;
        const kw = kws[n % Math.max(kws.length, 1)], tld = tl[Math.floor(n / Math.max(kws.length, 1)) % Math.max(tl.length, 1)];
        if (!kw || !tld) break;
        const u = `https://index.commoncrawl.org/${collection}-index?url=*${tld}&output=json&fl=url&limit=300&filter=${encodeURIComponent('mime:text/html')}&filter=${encodeURIComponent('status:200')}&filter=${encodeURIComponent('~url:' + kw)}`;
        try {
          const r = await get(u, 60000);
          if (!r.ok) { console.log(`[commoncrawl] ${r.status} for *${tld} ~ ${kw}`); continue; }
          for (const line of (await r.text()).split('\n')) {
            if (!line.trim().startsWith('{')) continue;
            let url; try { url = JSON.parse(line).url; } catch { continue; }
            const a = acceptable(url, unit.country);
            if (a && !out.some(o => o.site.url === a.url)) out.push({ site: a, keyword: kw });
          }
        } catch (e) { console.log(`[commoncrawl] failed for *${tld} ~ ${kw}: ${String(e.message || e).slice(0, 40)}`); }
      }
      return out.slice(0, max);
    },
  };
}
