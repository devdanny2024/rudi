import { acceptable, inCountryTld } from './common.js';
import { hostOf } from '../lib/extract.js';

/**
 * Our own crawler's frontier: outbound links found on the sites and directories we already read, kept on disk.
 * Persistent: { queue: [{url, country, segment, depth}], seen: [host] }. Obeys robots.txt and per-host rate limits like every other crawl.
 */
export function frontier({ data }) {
  data.queue ||= []; data.seen ||= [];
  const seen = new Set(data.seen);
  return {
    name: 'frontier',
    available: () => true,
    /** Add links found on a crawled page. depth limits how far from the seeds we wander. */
    add(links, { country, segment, depth = 1 }) {
      let n = 0;
      for (const l of links) {
        if (depth > 2) break;
        const a = acceptable(l.url, country);
        const h = a && hostOf(a.url);
        if (!a || seen.has(h) || n >= 12) continue;
        seen.add(h); data.seen.push(h);
        data.queue.push({ url: a.url, requireCity: a.requireCity, country, segment, depth });
        n++;
      }
      if (data.seen.length > 50000) data.seen.splice(0, data.seen.length - 50000);
      return n;
    },
    async discover(unit, { max }) {
      const out = [];
      for (let i = 0; i < data.queue.length && out.length < max; i++) {
        const q = data.queue[i];
        if (q.country === unit.country && (q.segment === unit.segment || !q.segment)) { out.push({ site: { url: q.url, requireCity: q.requireCity } }); data.queue.splice(i--, 1); }
      }
      return out;
    },
    size: () => data.queue.length,
    inCountryTld,
  };
}
