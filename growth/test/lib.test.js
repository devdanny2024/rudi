import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRobots, allowedBy } from '../src/lib/http.js';
import { cleanEmail, cleanPhone } from '../src/lib/validate.js';
import { extractPage, brandFromTitle } from '../src/lib/extract.js';
import { LeadIndex, toCsv } from '../src/lib/store.js';

test('robots.txt: specific group wins, longest rule wins, crawl-delay read', () => {
  const r = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok\nCrawl-delay: 5\n\nUser-agent: RudiResearchBot\nDisallow: /no\n');
  assert.equal(allowedBy(r, '/no/x'), false);
  assert.equal(allowedBy(r, '/private/x'), true); // the bot-specific group replaces the * group
  const star = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok\nCrawl-delay: 5\n');
  assert.equal(allowedBy(star, '/private/x'), false);
  assert.equal(allowedBy(star, '/private/ok'), true);
  assert.equal(star.crawlDelay, 5000);
});

test('emails: syntax, role inboxes, placeholders', () => {
  assert.equal(cleanEmail('mailto:Info@Acme.com.ng?subject=Hi').email, 'info@acme.com.ng');
  assert.equal(cleanEmail('noreply@acme.com').reason, 'role inbox');
  assert.equal(cleanEmail('youremail@gmail.com').reason, 'placeholder');
  assert.equal(cleanEmail('logo@2x.png').email, null);
  assert.equal(cleanEmail('not an email').email, null);
});

test('phones: Nigerian numbers normalised, placeholders and foreign numbers dropped', () => {
  assert.equal(cleanPhone('0803 999 0000'), '+2348039990000');
  assert.equal(cleanPhone('+234 (0) 908 877 8873'), '+2349088778873');
  assert.equal(cleanPhone('+234 800 000 0000'), null);
  assert.equal(cleanPhone('+1 305 555 4555'), null);
});

test('extract: mailto, tel, wa.me, cloudflare-obfuscated email, no pattern guessing', () => {
  const html = `<html><head><title>Lekki Stays | Shortlets in Lagos</title></head><body>
    <a href="mailto:hello@lekkistays.ng">Email us</a><a href="tel:+2348031112222">Call</a>
    <a href="https://wa.me/2348033334444">WhatsApp</a>
    <a class="__cf_email__" data-cfemail="${[...'bookings@lekkistays.ng'].reduce((a, c, i) => a + (i ? (c.charCodeAt(0) ^ 0x42).toString(16).padStart(2, '0') : '42' + (c.charCodeAt(0) ^ 0x42).toString(16).padStart(2, '0')), '')}">[protected]</a>
    <p>Founder: Ada. noreply@lekkistays.ng</p></body></html>`;
  const f = extractPage(html, 'https://lekkistays.ng/');
  assert.deepEqual([...f.emails.keys()].sort(), ['bookings@lekkistays.ng', 'hello@lekkistays.ng']);
  assert.deepEqual([...f.phones].sort(), ['+2348031112222', '+2348033334444']);
  assert.equal(brandFromTitle('Lekki Stays | Shortlets in Lagos', 'lekkistays.ng'), 'Lekki Stays');
});

test('dedupe by email and phone, csv export neutralises formulas', () => {
  const idx = new LeadIndex();
  assert.equal(idx.add({ email: 'a@x.com', phone: '' }), true);
  assert.equal(idx.add({ email: 'A@x.com', phone: '+2348031112222' }), false);
  assert.equal(idx.add({ email: '', phone: '+2348031112222' }), true);
  assert.equal(idx.add({ email: 'b@x.com', phone: '+2348031112222' }), false);
  assert.match(toCsv([{ segment: 'hosts', company: '=HYPERLINK("x")' }]), /'=HYPERLINK/);
});
