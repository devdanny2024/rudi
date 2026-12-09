#!/usr/bin/env node
// npm run daily : one rotation step of discovery + crawling. Meant for cron, once a day.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawlMany, expandDirectory, newStats } from './find.js';
import { LeadIndex, loadLeads, saveLeads } from './lib/store.js';
import { loadJson, saveJson, today } from './lib/state.js';
import { hostOf, extractPage } from './lib/extract.js';
import { known } from './discovery/known.js';
import { searxng } from './discovery/searxng.js';
import { commoncrawl } from './discovery/commoncrawl.js';
import { frontier } from './discovery/frontier.js';
import { pushLeads } from './push.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The next `count` (country, city, segment) units. Country order gives Nigeria 40% and the rest 20% each; hosts get half the segment slots. */
export function nextUnits(cfg, state, count) {
  state.cursor ||= { n: 0, perCountry: {} };
  const units = [];
  for (let i = 0; i < count; i++) {
    const country = cfg.countryOrder[state.cursor.n % cfg.countryOrder.length];
    state.cursor.n++;
    const k = state.cursor.perCountry[country] ?? 0;
    state.cursor.perCountry[country] = k + 1;
    const cities = cfg.cities[country];
    units.push({ country, city: cities[k % cities.length], segment: cfg.segmentOrder[k % cfg.segmentOrder.length] });
    units[i].key = `${country}|${units[i].city}|${units[i].segment}`;
  }
  return units;
}

export async function daily(opts = {}) {
  const cap = Number(opts.cap ?? process.env.LEADS_DAILY_CAP ?? 60);
  const root = opts.root ?? ROOT;
  const stateFile = path.join(root, 'state', 'state.json'), frontierFile = path.join(root, 'state', 'frontier.json');
  const cfg = opts.cfg ?? loadJson(path.join(root, 'queries.json'), null);
  const state = loadJson(stateFile, {});
  const fdata = loadJson(frontierFile, { queue: [], seen: [] });
  state.visited ||= [];
  const day = today();
  const visited = new Set(state.visited);
  const index = new LeadIndex(loadLeads(root));
  const before = index.leads.length;

  const fr = frontier({ data: fdata });
  const sources = opts.sources ?? [
    known({ sourcesFile: path.join(root, 'sources.json') }),
    fr,
    searxng({ queries: cfg.queries, state }),
    commoncrawl({ keywords: cfg.keywords, tlds: cfg.tlds, state }),
  ];
  const active = sources.filter(s => s.available());
  console.log(`Daily run ${day}. Discovery sources: ${active.map(s => s.name).join(', ')}. Cap ${cap} leads.`);

  const units = nextUnits(cfg, state, opts.units ?? 5);
  const produced = Object.fromEntries(active.map(s => [s.name, { sites: 0, leads: 0 }]));
  const stats = newStats();
  let budgetLeft = cap;

  for (let u = 0; u < units.length && budgetLeft > 0; u++) {
    const unit = units[u];
    const unitLimit = Math.max(1, Math.ceil(budgetLeft / (units.length - u)));
    console.log(`\n== ${unit.country} / ${unit.city} / ${unit.segment} (up to ${unitLimit} leads)`);
    const queue = [];
    for (const src of active) {
      let found = [];
      try { found = await src.discover(unit, { visited, max: 8, day }); } catch (e) { console.log(`[${src.name}] failed: ${String(e.message || e).slice(0, 80)}`); }
      for (const f of found) {
        if (f.directory) {
          if (visited.has(f.key)) continue;
          visited.add(f.key);
          for (const s of await expandDirectory(f.directory, stats)) queue.push({ site: { ...s, via: src.name }, group: { ...f.group, segment: unit.segment } });
        } else {
          queue.push({ site: { ...f.site, via: src.name }, group: f.group ? { ...f.group, segment: unit.segment } : { segment: unit.segment, country: unit.country, city: unit.city } });
        }
      }
    }
    const outbound = [];
    const before2 = index.leads.length;
    await crawlMany(queue, {
      index, limit: unitLimit, concurrency: 4, stats, visited: new Set([...visited].filter(() => false)), ctx: { outbound },
      onSite: ({ site, leads, added }) => {
        const key = site.listing ? site.url : hostOf(site.url);
        visited.add(hostOf(site.url) || key);
        const p = produced[site.via] ??= { sites: 0, leads: 0 };
        p.sites++; p.leads += added;
      },
    });
    // feed what we saw back into the frontier (outbound business links from sites and directories we read)
    const added = fr.add(outbound, { country: unit.country, segment: unit.segment, depth: 1 });
    budgetLeft -= index.leads.length - before2;
    console.log(`unit done: +${index.leads.length - before2} leads, ${added} new links on the frontier`);
  }

  const fresh = index.leads.slice(before);
  if (!opts.dry) {
    saveLeads(root, index.leads);
    state.visited = [...visited].slice(-40000);
    saveJson(stateFile, state); saveJson(frontierFile, fdata);
  }
  const push = opts.dry ? { pushed: false, reason: 'dry run' } : await pushLeads(fresh, day, opts.fetchImpl);
  const byCountry = {};
  for (const l of fresh) { const k = `${l.country} / ${l.segment}`; byCountry[k] = (byCountry[k] || 0) + 1; }
  const summary = { day, newLeads: fresh.length, cap, bySource: produced, byCountrySegment: byCountry, frontier: fr.size(), push, searchQueriesUsed: state.queriesDay === day ? state.queriesUsed : 0 };
  console.log('\nSUMMARY ' + JSON.stringify(summary));
  if (!active.some(s => s.name === 'searxng')) console.log('Note: SEARXNG_URL is not set, so new sites come from known sources, the frontier and Common Crawl only.');
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await daily({ dry: process.argv.includes('--dry') });
