#!/usr/bin/env node
// npm run find -- --segment hosts --city lagos --limit 200
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { politeGet } from './lib/http.js';
import { cheerioText, extractPage, contactCandidates, hostOf } from './lib/extract.js';
import { cleanEmail, cleanPhone, hasMail } from './lib/validate.js';
import { LeadIndex, loadLeads, saveLeads } from './lib/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FREEMAIL = /^(gmail|yahoo|ymail|outlook|hotmail|live|icloud|protonmail|proton|aol|zoho)\.(com|me|co\.uk|ng)$/i;
const GENERIC = /^(info|hello|hi|contact|enquir(y|ies)|inquir(y|ies)|bookings?|reservations?|reserve|sales|support|admin|office|team|mail|stay|stays|care|help|general|customercare|customerservice)$/i;
const SKIP_DIRECTORY_HOSTS = /(airbnb|booking|expedia|hotels|tripadvisor|agoda|trip|google|wikipedia|facebook|instagram|linkedin|twitter|youtube|jiji|vercel|wordpress|blogspot|wixsite|medium|github|gstatic|cloudflare|w3|schema|apple|microsoft|paystack|flutterwave|nigeriapropertycentre|privateproperty|propertypro)\./i;

export function parseArgs(argv) {
  const a = { segment: 'all', city: 'all', country: 'all', limit: 200, sources: path.join(ROOT, 'sources.json'), out: ROOT, concurrency: 4, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (k === 'dry') a.dry = true;
    else if (k in a) a[k] = typeof a[k] === 'number' ? Number(argv[++i]) : argv[++i];
  }
  return a;
}

const norm = s => String(s || '').toLowerCase().replace(/[\s_]+/g, '-');
const registrable = h => h.split('.').slice(-2).join('.');

/** Fetch a site's home page plus its contact/about/team pages, and turn what it publishes into leads. */
export async function crawlSite(site, group, stats, ctx = {}) {
  const home = await politeGet(site.url);
  if (!home.ok) { stats.pagesFailed[home.reason] = (stats.pagesFailed[home.reason] || 0) + 1; return []; }
  stats.pages++;
  if (site.listing) return listingLeads(home, site, group);
  if (site.requireCity && !mentionsCity(cheerioText(home.html), group.country || 'Nigeria')) return []; // a .com site that never mentions the target country's cities
  const baseHost = hostOf(home.url);
  const pages = [{ url: home.url, found: extractPage(home.html, home.url, group.country || 'Nigeria') }];
  ctx.outbound?.push(...pages[0].found.externalLinks.map(l => ({ ...l, from: home.url })));
  const extra = [...(site.pages || []), ...contactCandidates(pages[0].found, home.url, 3)];
  for (const u of [...new Set(extra)].slice(0, 4)) {
    if (hostOf(u) !== baseHost && !(site.pages || []).includes(u)) continue;
    const r = await politeGet(u);
    if (!r.ok) { stats.pagesFailed[r.reason] = (stats.pagesFailed[r.reason] || 0) + 1; continue; }
    stats.pages++;
    pages.push({ url: r.url, found: extractPage(r.html, r.url, group.country || 'Nigeria') });
  }

  const emails = new Map(); // email -> { ctx, src }
  const phones = []; // [{ p, src }]
  let company = site.name || null;
  for (const { url, found } of pages) {
    company ||= found.company;
    for (const [e, ctx] of found.emails) if (!emails.has(e)) emails.set(e, { ctx, src: url });
    for (const p of found.phones) if (!phones.some(x => x.p === p)) phones.push({ p, src: url });
  }
  company = (company || baseHost).replace(/\s+/g, ' ').slice(0, 100);

  // Only addresses that plausibly belong to this business: its own domain, or a free-mail address it published itself.
  const mine = [...emails].filter(([e]) => {
    const d = e.split('@')[1];
    return registrable(d) === registrable(baseHost) || FREEMAIL.test(d) || hostOf('https://' + d).split('.')[0] === baseHost.split('.')[0];
  });

  const country0 = group.country || 'Nigeria';
  const base = { segment: group.segment, country: country0, city: isAutoCity(group) ? (cityOf(pages.map(p => p.found.cityHint).join(' '), country0) || cityOf(cheerioText(home.html).slice(0, 8000), country0) || '') : group.city, company, found_at: new Date().toISOString().slice(0, 10) };
  const out = [];

  if (site.personal) { // a person's own site: one lead for them
    const f = pages[0].found;
    const name = (site.name || f.people[0]?.name || f.h1 || '').trim();
    const person = /^[A-Z][\w'’.-]+(\s+[A-Z][\w'’.-]+){1,3}$/.test(name) ? name : '';
    const [e, v] = mine[0] || [];
    const p = phones[0];
    if (person && (e || p)) out.push({ ...base, name: person, company: site.company || '', role: site.role || f.people[0]?.role || 'Software developer', email: e || '', phone: e ? '' : p.p, source_url: (v?.src || p.src), notes: site.notes || 'Personal site' });
    return out;
  }

  // people shown on team cards with their own published address
  const people = mine.filter(([, v]) => v.ctx?.name);
  for (const [e, v] of people.slice(0, 5)) out.push({ ...base, name: v.ctx.name, role: v.ctx.role || '', email: e, phone: '', source_url: v.src, notes: 'Listed on team page' });

  const generic = mine.filter(([, v]) => !v.ctx?.name);
  generic.sort(([a], [b]) => (GENERIC.test(b.split('@')[0]) ? 1 : 0) - (GENERIC.test(a.split('@')[0]) ? 1 : 0) || (FREEMAIL.test(a.split('@')[1]) ? 1 : 0) - (FREEMAIL.test(b.split('@')[1]) ? 1 : 0));
  const [primary, ...others] = generic;
  const notes = [others.length ? `Other published emails: ${others.slice(0, 3).map(([e]) => e).join(', ')}` : '', phones.length > 1 ? `Other phones: ${phones.slice(1, 3).map(x => x.p).join(', ')}` : ''].filter(Boolean).join('. ');
  if (primary || phones.length) {
    out.push({ ...base, name: '', role: '', email: primary?.[0] || '', phone: phones[0]?.p || '', source_url: primary?.[1].src || phones[0].src, notes });
  }
  return out;
}

const CITIES = {
  Nigeria: { Lagos: /lagos|ikeja|lekki|victoria island|ikoyi|ajah|surulere|yaba/i, Abuja: /abuja|maitama|wuse|garki|gwarinpa|jabi/i, 'Port Harcourt': /port harcourt/i },
  Ghana: { Accra: /accra|east legon|osu|cantonments|airport residential|tema|spintex/i, Kumasi: /kumasi/i },
  Rwanda: { Kigali: /kigali|kacyiru|kimihurura|nyarutarama|remera/i },
  'South Africa': { 'Cape Town': /cape town|sea point|camps bay|green point/i, Johannesburg: /johannesburg|sandton|rosebank|randburg|midrand|pretoria/i, Durban: /durban|umhlanga|ballito/i },
};
const cityOf = (t, country = 'Nigeria') => { for (const [c, re] of Object.entries(CITIES[country] || {})) if (re.test(t || '')) return c; return ''; };
export const mentionsCity = (t, country) => Object.values(CITIES[country] || {}).some(re => re.test(t || ''));
const isAutoCity = (g) => !g.city || g.city === (g.country || 'Nigeria');

/** A business-directory listing page: the business published these details there so people can contact it. */
function listingLeads(page, site, group) {
  let html = page.html;
  if (site.scope) { // only the listing's own contact block, not the directory's sidebar / "similar businesses"
    const $ = cheerio.load(page.html);
    const parts = $(site.scope).toArray().slice(0, site.scopeMax || 6).map(e => $.html(e));
    html = `<html><head><title>${$('title').text().replace(/</g, '')}</title></head><body><h1>${$('h1').first().text().replace(/</g, '')}</h1>${parts.join('\n')}</body></html>`;
  }
  const f = extractPage(html, page.url, group.country || 'Nigeria');
  const dirHost = registrable(hostOf(page.url));
  const emails = [...f.emails.keys()].filter(e => registrable(e.split('@')[1]) !== dirHost);
  const phones = [...f.phones];
  if (!emails.length && !phones.length) return [];
  const name = String(f.h1 ?? '').replace(/\s+/g, ' ').trim();
  const company = (name && name.length < 80 ? name : f.company) || hostOf(page.url);
  const pageText = cheerioText(html);
  const city = isAutoCity(group) ? (cityOf(f.cityHint, group.country) || cityOf(pageText.slice(0, 6000), group.country) || '') : group.city;
  const rest = emails.slice(1, 3);
  return [{ segment: group.segment, country: group.country || 'Nigeria', name: '', company, role: '', email: emails[0] || '', phone: phones[0] || '', city,
    found_at: new Date().toISOString().slice(0, 10), source_url: page.url, notes: [site.notes, rest.length ? `Other published emails: ${rest.join(', ')}` : '', phones.length > 1 ? `Other phones: ${phones.slice(1, 3).join(', ')}` : ''].filter(Boolean).join('. ') }];
}

/** Collect candidate business sites from a directory / list page (outbound links only). */
export async function expandDirectory(dir, stats) {
  if (dir.mode === 'listings') {
    const out = [], seenL = new Set();
    for (const u of [dir.url, ...(dir.urls || [])]) {
      const r = await politeGet(u);
      if (!r.ok) { stats.pagesFailed[r.reason] = (stats.pagesFailed[r.reason] || 0) + 1; continue; }
      stats.pages++;
      const f = extractPage(r.html, r.url);
      const inc = new RegExp(dir.include || '.');
      for (const l of f.links) {
        const clean = l.url.split('#')[0];
        if (inc.test(clean) && !seenL.has(clean) && out.length < (dir.maxSites || 40)) { seenL.add(clean); out.push({ url: clean, listing: true, scope: dir.scope, notes: dir.notes || '' }); }
      }
    }
    return out;
  }
  const r = await politeGet(dir.url);
  if (!r.ok) { stats.pagesFailed[r.reason] = (stats.pagesFailed[r.reason] || 0) + 1; return []; }
  stats.pages++;
  const f = extractPage(r.html, r.url);
  const include = dir.include ? new RegExp(dir.include, 'i') : null;
  const exclude = dir.exclude ? new RegExp(dir.exclude, 'i') : null;
  const seen = new Set();
  const sites = [];
  for (const l of f.externalLinks) {
    const u = new URL(l.url);
    if (SKIP_DIRECTORY_HOSTS.test(u.hostname + '.') || seen.has(u.hostname)) continue;
    if (include && !include.test(l.url + ' ' + l.label)) continue;
    if (exclude && exclude.test(l.url + ' ' + l.label)) continue;
    seen.add(u.hostname);
    sites.push({ url: u.origin + '/', name: '' });
    if (sites.length >= (dir.maxSites || 30)) break;
  }
  return sites;
}

/**
 * Crawl a queue of {site, group} items: fetch, extract, validate (MX), dedupe, add to the shared index.
 * Stops when `limit` new leads were added. `visited` (a Set) is updated. onSite({site, group, leads, added}) is called per site.
 */
export async function crawlMany(queue, { index, limit, concurrency = 4, stats, visited = new Set(), dry = false, ctx = {}, onSite = () => {} }) {
  const before = index.leads.length;
  let stop = false;
  const worker = async () => {
    while (queue.length && !stop) {
      const { site, group } = queue.shift();
      const host = site.listing ? site.url : hostOf(site.url);
      if (!host || visited.has(host)) continue;
      visited.add(host);
      stats.sites++;
      let leads = [];
      try { leads = await crawlSite(site, group, stats, ctx); } catch (e) { console.error('  error', host, String(e).slice(0, 80)); }
      if (!leads.length) stats.noContact++;
      let added = 0;
      for (const l of leads) {
        stats.found++;
        if (l.email && !(await hasMail(l.email.split('@')[1]))) { stats.badMx++; if (!l.phone) continue; l.email = ''; }
        const clean = Object.fromEntries(Object.entries(l).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
        if (index.leads.length - before >= limit) { stop = true; break; }
        if (dry) { console.log(JSON.stringify(clean)); continue; }
        if (index.add(clean)) { stats.added++; added++; } else stats.dupes++;
      }
      onSite({ site, group, leads, added });
      console.log(`[${stats.sites}] ${host.replace(/^https?:\/\/(www\.)?/, '')}: ${leads.length} contact(s), total new ${index.leads.length - before}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}

export const newStats = () => ({ sites: 0, pages: 0, pagesFailed: {}, found: 0, added: 0, dupes: 0, badMx: 0, noContact: 0 });

/** Expand a group's sites and directories into queue items. */
export async function queueFromGroups(groups, stats) {
  const queue = [];
  for (const g of groups) {
    for (const s of g.sites || []) queue.push({ site: typeof s === 'string' ? { url: s } : s, group: g });
    for (const d of g.directories || []) for (const s of await expandDirectory(d, stats)) queue.push({ site: s, group: g });
  }
  return queue;
}

export async function run(args) {
  const cfg = JSON.parse(fs.readFileSync(args.sources, 'utf8'));
  const wantSeg = norm(args.segment), wantCity = norm(args.city), wantCountry = norm(args.country);
  const groups = cfg.groups.filter(g => (wantSeg === 'all' || g.segment === wantSeg) && (wantCountry === 'all' || norm(g.country || 'Nigeria') === wantCountry) && (wantCity === 'all' || norm(g.city) === wantCity));
  const index = new LeadIndex(loadLeads(args.out));
  const stats = newStats();
  const queue = await queueFromGroups(groups, stats);
  await crawlMany(queue, { index, limit: args.limit, concurrency: args.concurrency, stats, dry: args.dry });
  if (!args.dry) saveLeads(args.out, index.leads);
  const bySeg = {};
  for (const l of index.leads) bySeg[`${l.country || 'Nigeria'} / ${l.segment}`] = (bySeg[`${l.country || 'Nigeria'} / ${l.segment}`] || 0) + 1;
  console.log('\nDone.', JSON.stringify(stats));
  console.log('Total leads on file:', index.leads.length, JSON.stringify(bySeg));
  return { stats, leads: index.leads };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(parseArgs(process.argv.slice(2)));
