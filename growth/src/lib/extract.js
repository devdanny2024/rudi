import * as cheerio from 'cheerio';
import { cleanEmail, cleanPhone } from './validate.js';

const SOCIAL = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|tiktok|pinterest|wa|whatsapp|t|telegram|google|goo|bit|maps|apple|play|apps)\.(com|me|gl|ly|app)$/i;
const CONTACT_LINK = /contact|about|team|people|staff|leadership|management|reach|get-in-touch|enquir|inquir|speakers?|organi[sz]ers|who-we-are|company/i;
const PHONE_RE = /(?:\+\s?\d{2,3}|\b0)[\d\s().-]{8,14}\d/g;
const EMAIL_RE = /[a-z0-9._%+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

function cfDecode(hex) {
  const k = parseInt(hex.slice(0, 2), 16);
  let out = '';
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ k);
  return out;
}

const text = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const looksLikeName = s => /^[A-Z][A-Za-z'’.-]+(\s+[A-Z][A-Za-z'’.-]+){1,3}$/.test(s) && s.length < 40 && !/\b(team|contact|about|our|services|home|apartments?|limited|ltd|solutions|properties|company|support|sales|office|us|we|the|and|for)\b/i.test(s);

export function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }

/** Pull everything the site itself publishes for being contacted. No guessing, no pattern-built addresses. */
export function extractPage(html, pageUrl, country = 'Nigeria') {
  const $ = cheerio.load(html);
  const found = { emails: new Map(), phones: new Set(), people: [], company: null, cityHint: null, links: [], externalLinks: [] };

  const addEmail = (raw, ctx) => {
    const { email } = cleanEmail(raw);
    if (email && !found.emails.has(email)) found.emails.set(email, ctx || {});
  };

  // JSON-LD
  $('script[type="application/ld+json"]').each((_, el) => {
    let data; try { data = JSON.parse($(el).contents().text()); } catch { return; }
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      const t = [].concat(n['@type'] || []).join(' ');
      if (/Organization|LocalBusiness|Hotel|LodgingBusiness|RealEstateAgent|Corporation|ProfessionalService|Store|Apartment|Accommodation/i.test(t)) {
        if (n.name && !found.company) found.company = text(String(n.name));
        if (n.email) addEmail(n.email);
        if (n.telephone) { const p = cleanPhone(String(n.telephone), country); if (p) found.phones.add(p); }
        const loc = n.address?.addressLocality; if (loc) found.cityHint = text(String(loc));
        for (const c of [].concat(n.contactPoint || [])) { if (c?.email) addEmail(c.email); if (c?.telephone) { const p = cleanPhone(String(c.telephone), country); if (p) found.phones.add(p); } }
      }
      if (/Person/i.test(t) && n.name) {
        const e = n.email ? cleanEmail(n.email).email : null;
        if (e) { found.people.push({ name: text(n.name), role: text(n.jobTitle || ''), email: e }); addEmail(e, { name: text(n.name), role: text(n.jobTitle || '') }); }
      }
      Object.values(n).forEach(v => typeof v === 'object' && walk(v));
    };
    walk(data);
  });

  // Cloudflare-obfuscated addresses (the site's own published address, rendered by a script)
  $('[data-cfemail]').each((_, el) => addEmail(cfDecode($(el).attr('data-cfemail')), personAround($, el)));

  // mailto / tel / wa.me links
  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') || '').trim();
    if (/^mailto:/i.test(href)) addEmail(href, personAround($, el));
    else if (/^tel:/i.test(href)) { const p = cleanPhone(decodeURIComponent(href.slice(4)), country); if (p) found.phones.add(p); }
    else {
      const wa = href.match(/(?:wa\.me\/|api\.whatsapp\.com\/send\/?\?(?:[^#]*&)?phone=|whatsapp\.com\/send\?phone=)\+?(\d{10,15})/i);
      if (wa) { const p = cleanPhone('+' + wa[1], country); if (p) found.phones.add(p); }
    }
    try {
      const u = new URL(href, pageUrl);
      if (!/^https?:$/.test(u.protocol)) return;
      u.hash = '';
      const label = text($(el).text());
      if (hostOf(u.href) === hostOf(pageUrl)) found.links.push({ url: u.href, label });
      else if (!SOCIAL.test(u.hostname.replace(/^www\./, ''))) found.externalLinks.push({ url: u.href, label });
    } catch { /* bad href */ }
  });

  // visible text (footer/contact blocks included); drop script/style first
  $('script, style, noscript').remove();
  $('body *').each((_, e) => { $(e).prepend(' ').append(' '); }); // keep neighbouring elements from gluing together ("Email" + "info@x.com")
  const body = text($('body').text());
  for (const m of body.matchAll(EMAIL_RE)) addEmail(m[0]);
  for (const m of body.matchAll(PHONE_RE)) { const p = cleanPhone(m[0], country); if (p) found.phones.add(p); }

  const title = text($('title').first().text());
  found.company ||= text($('meta[property="og:site_name"]').attr('content')) || brandFromTitle(title, hostOf(pageUrl));
  found.title = title;
  found.h1 = text($('h1').first().text());
  return found;
}

/** For a mail link, look a few ancestors up for a heading that is a person's name (team cards). */
function personAround($, el) {
  let node = $(el);
  for (let i = 0; i < 3; i++) {
    node = node.parent();
    if (!node.length) break;
    const heads = node.find('h2, h3, h4, h5, strong, b').toArray().map(h => text($(h).text())).filter(Boolean);
    if (heads.length && heads.length <= 4) {
      const name = heads.find(looksLikeName);
      if (name) {
        const role = text(node.find('p, span, small, em, h5, h6').filter((_, e) => text($(e).text()).length > 2 && text($(e).text()).length < 60 && text($(e).text()) !== name).first().text());
        return { name, role: /@|\d{4}/.test(role) ? '' : role };
      }
      break;
    }
  }
  return {};
}

export function contactCandidates(found, pageUrl, max = 4) {
  const seen = new Set([pageUrl]);
  const out = [];
  for (const l of found.links) {
    const path = new URL(l.url).pathname;
    if (seen.has(l.url) || /\.(pdf|jpe?g|png|zip)$/i.test(path)) continue;
    if (CONTACT_LINK.test(path) || CONTACT_LINK.test(l.label)) { seen.add(l.url); out.push(l.url); }
  }
  // contact pages first, then team/about
  out.sort((a, b) => (/contact|reach|touch|enquir|inquir/i.test(b) ? 1 : 0) - (/contact|reach|touch|enquir|inquir/i.test(a) ? 1 : 0));
  return out.slice(0, max);
}

/** Pick the title segment that looks like the brand (shares letters with the domain); otherwise a tidy version of the domain. */
export function brandFromTitle(title, host) {
  const stem = host.split('.')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  const norm = x => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const segs = title.split(/\s[|–—-]\s|\s·\s|:\s/).map(x => x.trim()).filter(Boolean);
  const hit = segs.find(x => norm(x) && (norm(x).includes(stem) || stem.includes(norm(x))) && x.length <= 50);
  if (hit) return hit;
  return stem.replace(/(shortlets?|apartments?|homes?|stays?)$/, ' $1').trim().replace(/\b\w/g, c => c.toUpperCase());
}

export const cheerioText = html => { const $ = cheerio.load(html); $('script, style, noscript').remove(); return text($('body').text()); };
