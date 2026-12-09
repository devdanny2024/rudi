import fs from 'node:fs';

/** Sites and directories already listed in sources.json that this run has not visited yet. Needs nothing. */
export function known({ sourcesFile }) {
  return {
    name: 'known',
    available: () => fs.existsSync(sourcesFile),
    async discover(unit, { visited, max }) {
      const cfg = JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));
      const out = [];
      for (const g of cfg.groups) {
        if ((g.country || 'Nigeria') !== unit.country || g.segment !== unit.segment) continue;
        if (g.city && g.city !== unit.city && g.city !== unit.country) continue;
        for (const s of g.sites || []) {
          const site = typeof s === 'string' ? { url: s } : s;
          if (!visited.has(new URL(site.url).hostname.replace(/^www\./, ''))) out.push({ site, group: g });
        }
        for (const d of g.directories || []) {
          const key = 'dir:' + d.url;
          if (!visited.has(key)) { out.push({ directory: d, group: g, key }); }
        }
        if (out.length >= max) break;
      }
      return out.slice(0, max);
    },
  };
}
