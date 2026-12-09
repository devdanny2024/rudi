// Rudi waitlist API (Vercel Function, private Vercel Blob store "rudi-waitlist").
// POST /api/waitlist        public: { email, first, seg, company(honeypot) } -> stores one JSON per email
// GET  /api/waitlist        admin:  Authorization: Bearer $WAITLIST_ADMIN_KEY -> CSV of every sign-up
import { put, list, get } from '@vercel/blob';
import { createHash, timingSafeEqual } from 'node:crypto';

const SEGMENTS = new Set(['resident', 'household', 'property']);
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

// light per-instance throttle: 8 posts per IP per 10 minutes
const hits = new Map();
function throttled(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 8;
}
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

export async function POST(request) {
  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  if (throttled(ip)) return json(429, { error: 'Too many attempts. Try again in a few minutes.' });

  let body;
  try {
    const text = await request.text();
    if (text.length > 4000) return json(413, { error: 'That request is too large.' });
    body = JSON.parse(text);
  } catch { return json(400, { error: 'Send the form as JSON.' }); }

  if (clean(body.company, 100)) return json(200, { ok: true }); // bot filled the hidden field

  const email = clean(body.email, 254).toLowerCase();
  if (!EMAIL.test(email)) return json(400, { error: 'Enter an email address like name@example.com.', field: 'email' });
  const seg = SEGMENTS.has(body.seg) ? body.seg : 'resident';
  const first = clean(body.first, 160);
  const ref = clean(body.ref, 40).replace(/[^A-Za-z0-9_-]/g, ''); // lead code from a cold email or call link
  const source = clean(body.source, 60); // utm_source

  const id = createHash('sha256').update(email).digest('hex').slice(0, 32);
  const pathname = `signups/${id}.json`;
  let createdAt = new Date().toISOString();
  try {
    const prev = await get(pathname, { access: 'private', useCache: false });
    if (prev?.stream) { const old = JSON.parse(await new Response(prev.stream).text()); if (old.createdAt) createdAt = old.createdAt; }
  } catch { /* first sign-up for this email */ }

  const record = {
    email, first, seg, ref, source, createdAt, updatedAt: new Date().toISOString(),
    country: request.headers.get('x-vercel-ip-country') || '',
    referrer: clean(request.headers.get('referer'), 300),
  };
  if (!ref && !source) { // keep attribution from an earlier visit when this one carries none
    try { const prev = await get(pathname, { access: 'private', useCache: false }); if (prev?.stream) { const o = JSON.parse(await new Response(prev.stream).text()); record.ref = o.ref || ''; record.source = o.source || ''; } } catch {}
  }
  try {
    await put(pathname, JSON.stringify(record), {
      access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json',
    });
  } catch (e) {
    console.error('waitlist put failed', e);
    return json(503, { error: 'We couldn’t save that right now. Try again in a minute.' });
  }
  return json(200, { ok: true });
}

function authorized(request) {
  const key = process.env.WAITLIST_ADMIN_KEY || '';
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!key || !got) return false;
  const a = Buffer.from(key), b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function GET(request) {
  if (!authorized(request)) return json(401, { error: 'Admin key required.' });
  const rows = [];
  let cursor;
  do {
    const page = await list({ prefix: 'signups/', cursor, limit: 1000 });
    const recs = await Promise.all(page.blobs.map(async b => {
      try { const r = await get(b.pathname, { access: 'private', useCache: false }); return JSON.parse(await new Response(r.stream).text()); }
      catch { return null; }
    }));
    rows.push(...recs.filter(Boolean));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const cols = ['createdAt', 'email', 'seg', 'first', 'country', 'referrer', 'updatedAt', 'ref', 'source'];
  const csv = [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n') + '\n';
  return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'x-total': String(rows.length) } });
}
