// Polite fetching: generic User-Agent, robots.txt respected, one request per host every 1.5 s, never logs in.
export const USER_AGENT = 'RudiResearchBot/1.0';
const DELAY_MS = Number(process.env.RUDI_DELAY_MS || 1500);
const MAX_BYTES = 1_500_000;

const hostDelay = new Map();   // host -> delay from robots Crawl-delay (never below DELAY_MS)
const nextAt = new Map();     // host -> earliest time of the next request
const robotsCache = new Map(); // origin -> rules

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Reserve the next slot for this host (at least DELAY_MS after the previous request), then wait for it. */
async function throttle(host) {
  const t = Math.max(Date.now(), nextAt.get(host) || 0);
  nextAt.set(host, t + (hostDelay.get(host) || DELAY_MS));
  const wait = t - Date.now();
  if (wait > 0) await sleep(wait);
}

export function parseRobots(text) {
  const groups = [];
  let cur = null, lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase()); lastWasAgent = true;
    } else if (k === 'crawl-delay' && cur) { cur.delay = Number(v) * 1000 || 0; lastWasAgent = false;
    } else if ((k === 'disallow' || k === 'allow') && cur) {
      lastWasAgent = false;
      if (v || k === 'disallow') cur.rules.push({ allow: k === 'allow', path: v });
    } else lastWasAgent = false;
  }
  const delays = groups.filter(g => g.agents.includes('*') || g.agents.some(a => 'rudiresearchbot'.includes(a))).map(g => g.delay).filter(Boolean);
  const mine = groups.filter(g => g.agents.some(a => 'rudiresearchbot'.includes(a) && a !== '*' && a));
  const use = mine.length ? mine : groups.filter(g => g.agents.includes('*'));
  const out = use.flatMap(g => g.rules);
  out.crawlDelay = Math.max(0, ...delays);
  return out;
}

const toRegex = p => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));

export function allowedBy(rules, pathAndQuery) {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue; // empty Disallow allows everything
    if (toRegex(r.path).test(pathAndQuery) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

async function rawFetch(url, opts = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
    headers: { 'user-agent': USER_AGENT, accept: opts.accept || 'text/html,application/xhtml+xml', 'accept-language': 'en' },
  });
  return res;
}

export async function robotsFor(url) {
  const u = new URL(url);
  if (robotsCache.has(u.origin)) return robotsCache.get(u.origin);
  let rules = [];
  try {
    await throttle(u.host);
    const res = await rawFetch(u.origin + '/robots.txt', { accept: 'text/plain' });
    if (res.ok && /text|plain/.test(res.headers.get('content-type') || 'text/plain')) rules = parseRobots((await res.text()).slice(0, 200_000));
    else if (res.status === 401 || res.status === 403) rules = [{ allow: false, path: '/' }]; // be conservative when robots itself is forbidden
  } catch { /* no robots.txt reachable: nothing disallowed */ }
  if (rules.crawlDelay) hostDelay.set(u.host, Math.max(DELAY_MS, rules.crawlDelay));
  robotsCache.set(u.origin, rules);
  return rules;
}

/** Returns { ok, status, url, html, reason }. Skips (reason 'robots') anything robots.txt disallows. Never throws. */
export async function politeGet(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: 'protocol' };
    const rules = await robotsFor(url);
    if (!allowedBy(rules, u.pathname + u.search)) return { ok: false, reason: 'robots' };
    if ((hostDelay.get(u.host) || 0) > 12000) return { ok: false, reason: 'crawl-delay too long' };
    await throttle(u.host);
    const res = await rawFetch(url);
    if (!res.ok) return { ok: false, status: res.status, reason: `http ${res.status}` };
    const ct = res.headers.get('content-type') || '';
    if (!/html|xml/.test(ct)) return { ok: false, reason: 'not html' };
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) return { ok: false, reason: 'too large' };
    const body = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    // CAPTCHA / bot walls: stop, never bypass
    if (/cf-challenge|cf-turnstile|g-recaptcha|h-captcha|Attention Required! \| Cloudflare|Just a moment\.\.\./i.test(body.slice(0, 20000)) && body.length < 60000) return { ok: false, reason: 'bot wall' };
    return { ok: true, status: res.status, url: res.url, html: body };
  } catch (e) {
    return { ok: false, reason: String(e?.cause?.code || e?.name || e).slice(0, 60) };
  }
}
