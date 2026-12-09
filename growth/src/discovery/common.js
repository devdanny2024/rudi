import { hostOf } from '../lib/extract.js';

/** Hosts that are never business leads: marketplaces, social, search, big platforms. */
export const BLOCKED = /(^|\.)(airbnb|booking|expedia|hotels|tripadvisor|agoda|trip|kayak|google|bing|duckduckgo|yahoo|wikipedia|facebook|instagram|linkedin|twitter|x|youtube|tiktok|pinterest|github|gitlab|medium|reddit|quora|jiji|olx|vercel|netlify|wordpress|blogspot|wixsite|weebly|squarespace|cloudflare|amazon|alibaba|apple|microsoft|paystack|flutterwave|clutch|goodfirms|upwork|fiverr|glassdoor|indeed|jobberman|nigeriapropertycentre|privateproperty|propertypro|ghanapropertycentre|property24|privateproperty|houst|airbtics|techbehemoths|revenuebase|finelib|connectciti|ghanayello|businesslist|yellowpages|cozycozy|wikihow|forbes|techcabal|techpoint|businessday|guardian)\./i;

export const TLDS = { Nigeria: /\.(ng)$/i, Ghana: /\.(gh)$/i, Rwanda: /\.(rw)$/i, 'South Africa': /\.(za)$/i };
export const inCountryTld = (url, country) => TLDS[country]?.test(hostOf(url)) ?? false;

/** A site worth visiting: not blocked, and either on the country's TLD or a generic one we will check for city mentions. */
export function acceptable(url, country) {
  const h = hostOf(url);
  if (!h || BLOCKED.test(h + '.')) return null;
  const own = inCountryTld(url, country);
  const other = Object.entries(TLDS).some(([c, re]) => c !== country && re.test(h));
  if (other) return null; // belongs to a different target country
  return { url: new URL(url).origin + '/', requireCity: !own };
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
