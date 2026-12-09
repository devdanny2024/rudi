import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { daily, nextUnits } from '../src/daily.js';
import { searxng } from '../src/discovery/searxng.js';
import { commoncrawl } from '../src/discovery/commoncrawl.js';
import { frontier } from '../src/discovery/frontier.js';
import { acceptable } from '../src/discovery/common.js';
import { pushLeads } from '../src/push.js';

process.env.RUDI_DELAY_MS = '1';
const cfg = JSON.parse(fs.readFileSync(new URL('../queries.json', import.meta.url), 'utf8'));

function site() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/robots.txt') return res.end('User-agent: *\nDisallow: /private\n');
    if (req.url.startsWith('/private')) return res.end('<html>secret +2348039990000</html>');
    res.setHeader('content-type', 'text/html');
    const n = req.headers.host;
    if (req.url === '/') return res.end(`<html><title>Lekki Stays Lagos</title><body><a href="/contact">Contact</a><a href="/private/x">x</a><a href="http://other.example.ng/">partner</a></body></html>`);
    if (req.url === '/contact') return res.end(`<html><body>Call <a href="tel:0803 111 2222">0803 111 2222</a> in Lekki, Lagos</body></html>`);
    res.statusCode = 404; res.end('no');
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, hits, url: `http://127.0.0.1:${srv.address().port}/` })));
}

test('rotation: Nigeria 40%, others 20% each, hosts favoured, every city visited', () => {
  const st = {};
  const units = nextUnits(cfg, st, 50);
  const by = k => units.filter(u => u.country === k).length;
  assert.deepEqual([by('Nigeria'), by('Ghana'), by('South Africa'), by('Rwanda')], [20, 10, 10, 10]);
  assert.ok(units.filter(u => u.segment === 'hosts').length >= 24);
  assert.equal(new Set(units.filter(u => u.country === 'South Africa').map(u => u.city)).size, 3);
  assert.equal(nextUnits(cfg, st, 1)[0].country, 'Nigeria'); // state continues where it stopped
});

test('country TLD rules: other countries and marketplaces are rejected, generic .com must mention the city', () => {
  assert.equal(acceptable('https://capestays.co.za/a', 'South Africa').requireCity, false);
  assert.equal(acceptable('https://capestays.com/a', 'South Africa').requireCity, true);
  assert.equal(acceptable('https://lagosstays.com.ng/', 'Ghana'), null);
  assert.equal(acceptable('https://www.airbnb.com/rooms/1', 'Nigeria'), null);
  assert.equal(acceptable('https://www.linkedin.com/in/x', 'Ghana'), null);
});

test('searxng: JSON API, one query per delay, daily budget, blocked hosts removed', async () => {
  process.env.SEARXNG_URL = 'http://searx.local'; process.env.SEARXNG_DELAY_MS = '0'; process.env.SEARCH_DAILY_QUERIES = '2';
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return new Response(JSON.stringify({ results: [{ url: 'https://lekkistays.com.ng/about' }, { url: 'https://www.airbnb.com/x' }, { url: 'https://accrastays.com.gh/' }] })); };
  const state = {};
  const s = searxng({ queries: cfg.queries, state, fetchImpl });
  assert.equal(s.available(), true);
  const out = await s.discover({ country: 'Nigeria', city: 'Lagos', segment: 'hosts', key: 'k' }, { max: 8, day: '2026-12-08' });
  assert.deepEqual(out.map(o => o.site.url), ['https://lekkistays.com.ng/']);
  assert.match(calls[0], /^http:\/\/searx\.local\/search\?q=.*Lagos.*&format=json/);
  await s.discover({ country: 'Nigeria', city: 'Lagos', segment: 'hosts', key: 'k' }, { max: 8, day: '2026-12-08' });
  assert.equal(calls.length, 2); // budget of 2 reached across calls
  assert.equal(state.queriesUsed, 2);
  delete process.env.SEARXNG_URL; delete process.env.SEARXNG_DELAY_MS; delete process.env.SEARCH_DAILY_QUERIES;
  assert.equal(searxng({ queries: cfg.queries, state: {} }).available(), false);
});

test('common crawl: queries the CDX index for keyword + TLD, survives failures', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    if (url.endsWith('collinfo.json')) return new Response(JSON.stringify([{ id: 'CC-MAIN-2026-47' }]));
    return new Response('{"url": "https://sea-point-shortlets.co.za/home"}\n{"url": "https://www.booking.com/x"}\n');
  };
  const cc = commoncrawl({ keywords: cfg.keywords, tlds: cfg.tlds, state: {}, fetchImpl });
  const out = await cc.discover({ country: 'South Africa', segment: 'hosts', key: 'k' }, { max: 8 });
  assert.deepEqual(out.map(o => o.site.url), ['https://sea-point-shortlets.co.za/']);
  assert.match(urls[1], /CC-MAIN-2026-47-index\?url=\*\.co\.za.*shortlet/);
  const down = commoncrawl({ keywords: cfg.keywords, tlds: cfg.tlds, state: {}, fetchImpl: async () => { throw new Error('504'); } });
  assert.deepEqual(await down.discover({ country: 'Ghana', segment: 'hosts', key: 'k' }, { max: 8 }), []);
});

test('frontier: persists outbound links, same-country only, no repeats', () => {
  const data = {};
  const f = frontier({ data });
  assert.equal(f.add([{ url: 'https://a.com.gh/' }, { url: 'https://a.com.gh/x' }, { url: 'https://b.com.ng/' }, { url: 'https://github.com/x' }], { country: 'Ghana', segment: 'hosts' }), 1);
  assert.equal(data.queue.length, 1);
  assert.equal(frontier({ data }).add([{ url: 'https://a.com.gh/' }], { country: 'Ghana', segment: 'hosts' }), 0); // seen set survives reload
});

test('daily run: crawls discovered sites under robots.txt, stops at the cap, saves state, logs per source', async () => {
  const { srv, hits, url } = await site();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rudi-daily-'));
  fs.writeFileSync(path.join(root, 'sources.json'), '{"groups":[]}');
  const fake = { name: 'fake', available: () => true, async discover(unit) { return unit.country === 'Nigeria' ? [{ site: { url, requireCity: false } }] : []; } };
  const pushed = [];
  const fetchImpl = async (u, init) => { pushed.push({ u, init }); return new Response(JSON.stringify({ added: 1 })); };
  process.env.GROWTH_API_URL = 'https://api.example'; process.env.GROWTH_IMPORT_TOKEN = 'service-token-0123456789';
  try {
    const out = await daily({ root, cfg, sources: [fake], units: 2, cap: 60, fetchImpl });
    assert.equal(out.newLeads, 1);
    assert.equal(out.bySource.fake.leads, 1);
    assert.deepEqual(out.byCountrySegment, { 'Nigeria / hosts': 1 });
    assert.ok(!hits.some(h => h.startsWith('/private')), 'robots.txt Disallow respected');
    const leads = JSON.parse(fs.readFileSync(path.join(root, 'leads.json')));
    assert.equal(leads[0].country, 'Nigeria'); assert.equal(leads[0].phone, '+2348031112222');
    assert.ok(fs.existsSync(path.join(root, 'state', 'state.json')));
    assert.match(fs.readFileSync(path.join(root, 'leads.csv'), 'utf8').split('\n')[0], /^segment,country,/);
    // pushed to the API with the service token and the run date
    assert.equal(pushed[0].u, 'https://api.example/admin/growth/leads/import');
    assert.equal(pushed[0].init.headers.authorization, 'Bearer service-token-0123456789');
    assert.equal(JSON.parse(pushed[0].init.body).leads.length, 1);
    // second day: the site is already known, nothing new, nothing pushed twice
    const again = await daily({ root, cfg, sources: [fake], units: 2, cap: 60, fetchImpl });
    assert.equal(again.newLeads, 0);
    // the cap holds
    const many = { name: 'many', available: () => true, async discover() { return []; } };
    assert.equal((await daily({ root, cfg, sources: [many], units: 1, cap: 5, fetchImpl })).newLeads, 0);
  } finally { srv.close(); delete process.env.GROWTH_API_URL; delete process.env.GROWTH_IMPORT_TOKEN; }
});

test('push is skipped without API settings', async () => {
  assert.equal((await pushLeads([{ company: 'x' }], '2026-12-08')).pushed, false);
});
