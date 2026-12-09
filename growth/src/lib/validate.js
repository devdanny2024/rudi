import dns from 'node:dns/promises';

const ROLE_INBOX = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse|webmaster|bounces?|root|hostmaster|privacy|legal|billing|noc|security|newsletter|unsubscribe|dpo|gdpr|press|jobs|careers|recruitment|hr)$/i;
const EMAIL_RE = /^[a-z0-9._%+'-]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const JUNK_DOMAINS = /(^|\.)(example\.(com|org|net)|sentry\.io|wixpress\.com|sentry-next\.wixpress\.com|domain\.com|email\.com|yourdomain\.com|test\.com|mysite\.com|godaddy\.com)$/i;
const JUNK_EXT = /\.(png|jpe?g|gif|svg|webp|css|js|woff2?|ico)$/i;

export function cleanEmail(raw) {
  let e = String(raw || '').trim().toLowerCase().replace(/^mailto:/, '').split('?')[0].replace(/[.,;:)\]>]+$/, '');
  try { e = decodeURIComponent(e); } catch { /* keep */ }
  if (!EMAIL_RE.test(e) || e.length > 254 || JUNK_EXT.test(e)) return { email: null, reason: 'syntax' };
  const [local, domain] = e.split('@');
  if (ROLE_INBOX.test(local)) return { email: null, reason: 'role inbox' };
  if (/^(your-?e?mails?|yourname|your-?name|name|e?mail|username|user|someone|john\.?doe|firstname|lastname)$/i.test(local)) return { email: null, reason: 'placeholder' };
  if (JUNK_DOMAINS.test(domain) || /^[0-9a-f]{20,}$/.test(local)) return { email: null, reason: 'placeholder' };
  return { email: e };
}

export const COUNTRIES = {
  Nigeria: { cc: '234', len: 10, first: /^[1-9]/ },
  Ghana: { cc: '233', len: 9, first: /^[2-5]/ },
  Rwanda: { cc: '250', len: 9, first: /^[2789]/ },
  'South Africa': { cc: '27', len: 9, first: /^[1-8]/ },
};

/** Normalise to +E.164 for the target country only (numbers from other countries, placeholders and junk give null). */
export function cleanPhone(raw, country = 'Nigeria') {
  const c = COUNTRIES[country] || COUNTRIES.Nigeria;
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (!d) return null;
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = c.cc + d.slice(1);
  else if (d.length === c.len && country === 'Nigeria' && /^[789]/.test(d)) d = c.cc + d;
  else return null;
  if (d.startsWith(c.cc + '0')) d = c.cc + d.slice(c.cc.length + 1); // +234 (0) 803...
  if (!d.startsWith(c.cc)) return null;
  const rest = d.slice(c.cc.length);
  if (rest.length !== c.len || !c.first.test(rest)) return null;
  if (/^(\d)\1{6,}$/.test(rest) || /0{6,}/.test(rest) || /^1234567/.test(rest)) return null; // placeholders
  return '+' + d;
}

const mxCache = new Map();
/** MX lookup, falling back to an A record (RFC 5321 implicit MX). */
export function hasMail(domain) {
  domain = domain.toLowerCase();
  if (!mxCache.has(domain)) {
    mxCache.set(domain, (async () => {
      try { const mx = await dns.resolveMx(domain); if (mx.length && !mx.every(m => m.exchange === '' || m.exchange === '.')) return true; } catch { /* try A */ }
      try { return (await dns.resolve4(domain)).length > 0; } catch { return false; }
    })());
  }
  return mxCache.get(domain);
}
