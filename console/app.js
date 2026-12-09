const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** Small element builder: never puts text into innerHTML. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

/* ---------- API ---------- */
const API = (localStorage.getItem('rudiApi') || window.RUDI_API || 'http://localhost:4460').replace(/\/+$/, '');
let token = localStorage.getItem('rudiToken');

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(() => { throw Object.assign(new Error('Rudi is unreachable. Check your connection and try again.'), { status: 0 }); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { signOut(); throw new Error('Please sign in again.'); }
  if (!res.ok) throw Object.assign(new Error(data.error?.message || 'Something went wrong.'), { status: res.status, code: data.error?.code, data });
  return data;
}

function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg; t.classList.toggle('bad', !!bad); t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ---------- state ---------- */
const S = { me: null, homes: [], homeId: localStorage.getItem('rudiHome'), home: null, channels: null, credits: null, units: [], unitId: null };
const fmt = (n) => Number(n || 0).toLocaleString('en-GB');
const when = (ms) => new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const time = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/* ---------- sign in ---------- */
let authMode = 'login';
$$('[data-auth]').forEach((b) => b.addEventListener('click', () => {
  authMode = b.dataset.auth;
  $$('[data-auth]').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', x === b); });
  const up = authMode === 'signup';
  $('#name-field').hidden = !up;
  $('#auth-title').textContent = up ? 'Meet Rudi.' : 'Welcome back.';
  $('#auth-copy').textContent = up ? 'Create an account and try Rudi on a virtual home.' : 'Sign in to talk to your home.';
  $('#auth-submit').textContent = up ? 'Create account' : 'Sign in';
  $('#auth-form [name=password]').autocomplete = up ? 'new-password' : 'current-password';
  $('#auth-error').textContent = '';
}));
$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = $('#auth-submit');
  btn.disabled = true; $('#auth-error').textContent = '';
  try {
    const body = { email: f.get('email'), password: f.get('password') };
    if (authMode === 'signup') body.name = f.get('name');
    const r = await api('POST', authMode === 'signup' ? '/auth/signup' : '/auth/login', body);
    if (r.totpRequired || r.mfaRequired) throw new Error('This account uses two-step sign-in. Sign in from the admin page.');
    token = r.token; localStorage.setItem('rudiToken', token);
    await start();
  } catch (err) {
    const d = err.data?.error?.details;
    $('#auth-error').textContent = d && typeof d === 'object' ? Object.values(d).flat().join(' ') || err.message : err.message;
  } finally { btn.disabled = false; }
});
function signOut() {
  if (token) fetch(API + '/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${token}` } }).catch(() => {});
  token = null; localStorage.removeItem('rudiToken');
  $('#app').hidden = true; $('#auth').hidden = false;
}
$('#sign-out').addEventListener('click', signOut);
$('#account-button').addEventListener('click', (e) => { e.stopPropagation(); $('#account-menu').hidden = !$('#account-menu').hidden; });
document.addEventListener('click', (e) => {
  if (!e.target.closest('#account-menu')) $('#account-menu').hidden = true;
  if (!e.target.closest('#notes') && !e.target.closest('#bell')) $('#notes').hidden = true;
});

/* ---------- routing ---------- */
const routes = $$('[data-route]'), views = $$('[data-view]'), sidebar = $('.sidebar');
function showRoute(route) {
  const safe = views.some((v) => v.dataset.view === route) ? route : 'overview';
  views.forEach((v) => v.classList.toggle('active', v.dataset.view === safe));
  routes.forEach((r) => r.classList.toggle('active', r.dataset.route === safe));
  sidebar?.classList.remove('open');
  if (S.me) refreshView(safe);
}
const route = () => location.hash.slice(1) || 'overview';
window.addEventListener('hashchange', () => showRoute(route()));
$('.mobile-menu')?.addEventListener('click', () => sidebar?.classList.toggle('open'));
$$('[data-jump]').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.jump; }));
$('#today').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

/* ---------- boot ---------- */
async function health() {
  const pill = $('#system-pill');
  try { await fetch(API + '/health').then((r) => { if (!r.ok) throw 0; }); pill.lastChild.textContent = 'All systems operational'; pill.classList.remove('down'); }
  catch { pill.lastChild.textContent = 'Rudi is unreachable'; pill.classList.add('down'); }
}

async function start() {
  const ov = await api('GET', '/me/overview');
  S.me = ov.user; S.homes = ov.homes; S.credits = ov.credits;
  $('#auth').hidden = true; $('#app').hidden = false;
  $('#avatar').textContent = S.me.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  $('#account-name').textContent = S.me.name; $('#account-email').textContent = S.me.email;
  if (!S.homes.some((x) => x.id === S.homeId)) S.homeId = S.homes[0]?.id || null;
  paintHomeSelect();
  S.channels = await api('GET', '/channels/info').catch(() => null);
  showRoute(route());
  health(); loadNotes();
}

function paintHomeSelect() {
  const sel = $('#home-select');
  sel.replaceChildren(...S.homes.map((x) => h('option', { value: x.id, selected: x.id === S.homeId }, x.name)));
  const cur = S.homes.find((x) => x.id === S.homeId);
  $('#home-plan').textContent = cur ? `${cur.kind === 'unit' ? 'Short-let unit' : 'Home'} · ${cur.plan === 'pilot' ? 'Pilot' : cur.plan}` : 'No home yet';
}
$('#home-select').addEventListener('change', (e) => {
  S.homeId = e.target.value; localStorage.setItem('rudiHome', S.homeId);
  paintHomeSelect(); lastMsgId = 0; $('#thread').replaceChildren(); refreshView(route());
});

function refreshView(v) {
  const run = { overview: loadOverview, onboarding: loadRequests, properties: loadUnits, connections: loadConnections, plan: loadPlan }[v];
  run?.().catch((e) => toast(e.message, true));
}

/* ---------- overview ---------- */
let lastMsgId = 0, pending = null;

async function loadOverview() {
  if (!S.homeId) return;
  const [detail, ov, cr] = await Promise.all([api('GET', `/homes/${S.homeId}`), api('GET', '/me/overview'), api('GET', '/me/credits')]);
  S.home = detail; S.homes = ov.homes; S.credits = ov.credits;
  const virtual = detail.devices.length && detail.devices.every((d) => d.provider === 'sim');
  $('#overview-title').textContent = virtual ? 'Try Rudi on a virtual home.' : 'Your home is listening.';
  $('#overview-copy').textContent = virtual
    ? 'These devices are simulated, so you can try everything before installation. Text it like a real home.'
    : 'Control every connected room from one conversation.';
  paintDevices(detail.devices);
  paintCredits(ov.credits, cr);
  const online = detail.devices.filter((d) => d.online).length;
  $('#m-devices').textContent = detail.devices.length; $('#m-online').textContent = `${online} online`;
  $('#m-channels').textContent = `${ov.channels.length}`; $('#m-channels-note').textContent = ov.channels.length ? [...new Set(ov.channels.map((c) => c.channel === 'whatsapp' ? 'WhatsApp' : 'Telegram'))].join(' and ') : 'None linked yet';
  const paths = [...new Set(detail.devices.map((d) => d.provider))];
  $('#m-path').textContent = paths.includes('hub') && paths.includes('tuya') ? 'Hybrid' : paths.includes('hub') ? 'Rudi Local' : paths.includes('tuya') ? 'Tuya Cloud' : 'Virtual';
  $('#m-path-note').textContent = detail.hub.connected ? 'Hub connected' : detail.hub.paired ? 'Hub offline' : virtual ? 'Simulated devices' : 'No hub paired';
  const turns = (cr.last30Days || []).reduce((s, r) => s + r.turns, 0);
  $('#m-turns').textContent = fmt(turns); $('#m-turns-note').textContent = 'Understood instantly or by AI';
  paintChecklist(ov, detail);
  await loadThread();
}

function paintCredits(balance, cr) {
  const monthly = cr?.monthly || 0;
  $('#credit-number').textContent = fmt(balance);
  $('#credit-sub').textContent = monthly ? `of ${fmt(monthly)} this month` : 'left on this account';
  $('#credit-meter').style.width = `${Math.min(100, monthly ? (balance / monthly) * 100 : balance > 0 ? 100 : 0)}%`;
}

const KIND_ICON = { light: '◐', dimmer: '◐', switch: '⏻', plug: '⏻', ac: '❄', fan: '✣', tv: '▭', lock: '⌂', alarm: '◉', gate: '⇆', curtain: '▥', camera: '◎', sensor: '·' };
function paintDevices(devices) {
  const rooms = new Map();
  for (const d of devices) { const k = d.room || 'Other'; if (!rooms.has(k)) rooms.set(k, []); rooms.get(k).push(d); }
  $('#devices-note').textContent = devices.length ? 'Tap to switch' : '';
  const box = $('#device-rooms');
  if (!devices.length) return box.replaceChildren(h('p', { class: 'muted' }, 'No devices yet. Pair Rudi Local or link Smart Life on the Connections page.'));
  box.replaceChildren(...[...rooms].map(([room, ds]) => h('div', { class: 'device-room' },
    h('h3', {}, room),
    h('div', { class: 'device-tiles' }, ds.map((d) => {
      const active = d.state.on || d.state.armed || d.state.open || (d.kind === 'lock' && d.state.locked);
      return h('button', { class: `tile${active ? ' on' : ''}${d.online ? '' : ' offline'}`, 'aria-pressed': active ? 'true' : 'false', title: d.secure ? 'Asks you to confirm' : '', onclick: () => tap(d) },
        h('span', { class: 'tile-icon', 'aria-hidden': 'true' }, KIND_ICON[d.kind] || '·'),
        h('strong', {}, d.name), h('small', {}, d.summary));
    })))));
}

function opFor(d) {
  const s = d.state;
  switch (d.kind) {
    case 'lock': return s.locked ? 'unlock' : 'lock';
    case 'alarm': return s.armed ? 'disarm' : 'arm';
    case 'gate': case 'curtain': return s.open ? 'close' : 'open';
    case 'camera': case 'sensor': return null;
    default: return s.on ? 'off' : 'on';
  }
}
async function tap(d, confirmed = false) {
  const op = opFor(d);
  if (!op) return toast(`${d.name}: ${d.summary}`);
  try {
    const r = await api('POST', `/homes/${S.homeId}/devices/${d.id}/action`, { op, confirm: confirmed });
    toast(r.message);
  } catch (e) {
    if (e.code === 'needs_confirmation') return ask(e.message, () => tap(d, true));
    toast(e.message, true);
  }
  loadOverview();
}

function ask(question, onYes) {
  openModal(h('div', {}, h('h2', { id: 'modal-title' }, question), h('p', {}, 'Doors, gates and alarms always ask first.'),
    h('div', { class: 'modal-actions' },
      h('button', { class: 'primary', onclick: () => { closeModal(); onYes(); } }, 'Yes'),
      h('button', { class: 'secondary', onclick: closeModal }, 'No'))));
}

function paintChecklist(ov, detail) {
  const real = ov.homes.some((x) => x.devices > 0 && x.hub?.paired) || detail.devices.some((d) => d.provider !== 'sim');
  const items = [
    [true, 'Account created', 'With a virtual home to try'],
    [!!ov.channels.length, 'Link WhatsApp or Telegram', 'Text your home from your phone', 'connections'],
    [!!localStorage.getItem('rudiRequested') || S.requested, 'Send a setup request', 'Your installer checks what you have', 'onboarding'],
    [real, 'Connect real devices', 'Rudi Local or Smart Life', 'connections'],
  ];
  const done = items.filter((i) => i[0]).length;
  $('#progress-count').textContent = `${done} of ${items.length}`;
  $('#progress-bar').style.width = `${(done / items.length) * 100}%`;
  $('#checklist').replaceChildren(...items.map(([ok, t, s, go], i) => h('li', { class: ok ? 'done' : '' },
    h('span', {}, ok ? '✓' : String(i + 1)), h('div', {}, h('strong', {}, t), h('small', {}, s)),
    !ok && go ? h('button', { onclick: () => { location.hash = go; } }, 'Start') : null)));
}

function bubble(m) {
  const mine = m.actor !== 'rudi';
  const who = m.actor === 'rudi' ? 'R' : m.actor.startsWith('guest:') ? 'G' : m.actor.startsWith('cleaner:') ? 'C' : (S.me?.name?.[0] || 'Y');
  const via = m.channel && !['web', 'console'].includes(m.channel) ? h('em', {}, m.channel === 'console-sim' ? 'simulated' : m.channel) : null;
  return h('div', { class: `chat-line${mine ? ' me' : ''}` }, h('span', {}, who), h('p', {}, m.text.replace(/^\[tap\] /, 'Tapped: '), via));
}
async function loadThread() {
  const r = await api('GET', `/homes/${S.homeId}/messages?limit=30`);
  const t = $('#thread');
  if (!r.messages.length) { t.replaceChildren(bubble({ actor: 'rudi', text: 'What should we do at home?' })); lastMsgId = 0; return; }
  if (r.messages.at(-1).id === lastMsgId) return;
  lastMsgId = r.messages.at(-1).id;
  t.replaceChildren(...r.messages.map(bubble));
  t.scrollTop = t.scrollHeight;
}

async function send(text) {
  const t = $('#thread');
  t.append(bubble({ actor: S.me.id, text }), h('div', { class: 'chat-line typing' }, h('span', {}, 'R'), h('p', {}, '…')));
  t.scrollTop = t.scrollHeight;
  try {
    const r = await api('POST', `/homes/${S.homeId}/chat`, { text });
    $('.typing', t)?.remove();
    t.append(bubble({ actor: 'rudi', text: r.reply }));
    t.scrollTop = t.scrollHeight;
    pending = r.pending;
    $('#confirm-bar').hidden = !pending;
    if (pending) $('#confirm-text').textContent = pending.prompt.replace(/ Reply yes to confirm\.$/, '');
    paintDevices(r.devices);
    $('#credit-number').textContent = fmt(r.credits);
    lastMsgId = -1;
  } catch (e) {
    $('.typing', t)?.remove();
    t.append(bubble({ actor: 'rudi', text: e.message }));
  }
}
$('#command-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#command-input'), text = input.value.trim();
  if (!text || !S.homeId) return;
  input.value = ''; send(text);
});
$$('#suggestions button').forEach((b) => b.addEventListener('click', () => send(b.textContent)));
$$('[data-answer]').forEach((b) => b.addEventListener('click', () => { $('#confirm-bar').hidden = true; send(b.dataset.answer); }));

/* ---------- set up a home ---------- */
const OFFERS = { connect: { name: 'Rudi Connect' }, starter: { name: 'Rudi Starter Kit' }, properties: { name: 'Rudi for Properties' } };
const PROTOCOLS = { 'tuya-wifi': 'Tuya Wi‑Fi', zigbee: 'Local Zigbee', mixed: 'Hybrid', unknown: 'Needs an inspection' };
let step = 1, offer = '', protocol = '';
const back = $('#step-back'), next = $('#step-next');
function renderStep() {
  $$('[data-step]').forEach((s) => s.classList.toggle('active', +s.dataset.step === step));
  $('#step-number').textContent = step;
  back.disabled = step === 1; next.disabled = false;
  next.textContent = step === 4 ? 'Send setup request' : 'Continue';
}
function pickOffer(id) {
  offer = id;
  $$('[data-offer]').forEach((b) => b.classList.toggle('selected', b.dataset.offer === id));
  const fresh = id === 'starter';
  $('#device-title').textContent = fresh ? 'Is anything installed already?' : 'What kind of switches are installed?';
  $('#device-copy').textContent = fresh ? 'Tell us what is there today. We choose and source everything else.' : 'Choose what you know. If you’re unsure, we inspect the property instead of guessing.';
  $('#unknown-label').textContent = fresh ? 'Nothing yet or not sure' : 'I’m not sure';
  $('#unknown-copy').textContent = fresh ? 'We visit and plan the devices with you' : 'Book an on-site inspection';
  $('#units-field').hidden = id !== 'properties';
}
$$('[data-offer]').forEach((b) => b.addEventListener('click', () => pickOffer(b.dataset.offer)));
$$('[data-protocol]').forEach((b) => b.addEventListener('click', () => {
  protocol = b.dataset.protocol;
  $$('[data-protocol]').forEach((x) => x.classList.toggle('selected', x === b));
  const visit = protocol === 'unknown';
  $('#assessment-title').textContent = visit ? 'On-site inspection' : 'Remote review';
  $('#assessment-copy').textContent = visit ? 'We visit the property to identify switches, wiring, gateways, cameras and Wi‑Fi coverage.' : 'Upload model information or clear photos of each switch label and your camera or NVR.';
  $('#assessment-box-title').textContent = visit ? 'Inspection quoted before the visit' : 'Remote review included';
  $('#assessment-box-copy').textContent = visit ? 'You see the inspection quote and agree to it before anyone visits.' : 'Your installer reviews this before giving you the final equipment list.';
}));
function nudge(label) { next.textContent = label; setTimeout(() => { if (next.textContent === label) next.textContent = 'Continue'; }, 1400); }
back.addEventListener('click', () => { if (step > 1) { step -= 1; renderStep(); } });
next.addEventListener('click', async () => {
  if (step === 1 && !offer) return nudge('Choose an option');
  if (step === 2 && !protocol) return nudge('Choose an option');
  if (step < 4) {
    step += 1;
    if (step === 4) {
      $('#summary-offer').textContent = OFFERS[offer].name;
      $('#summary-protocol').textContent = PROTOCOLS[protocol];
      $('#inspection-summary strong').textContent = protocol === 'unknown' ? 'Needed · quoted before the visit' : 'Not needed';
    }
    return renderStep();
  }
  next.disabled = true; $('#setup-error').textContent = '';
  try {
    const units = parseInt($('#setup-units').value, 10);
    await api('POST', '/setup-requests', {
      offer, protocol: PROTOCOLS[protocol], address: $('#setup-address').value.trim() || undefined,
      units: offer === 'properties' && units > 0 ? units : undefined, notes: $('#setup-notes').value.trim() || undefined,
    });
    localStorage.setItem('rudiRequested', '1'); S.requested = true;
    next.textContent = 'Request sent';
    toast('Setup request sent. Your installer will contact you.');
    loadRequests();
  } catch (e) { next.disabled = false; $('#setup-error').textContent = e.message; }
});
const REQ_STATUS = { new: 'Received', contacted: 'Installer in touch', scheduled: 'Visit booked', installed: 'Installed', closed: 'Closed' };
async function loadRequests() {
  const r = await api('GET', '/setup-requests');
  if (r.requests.length) { S.requested = true; localStorage.setItem('rudiRequested', '1'); }
  $('#requests').replaceChildren(...(r.requests.length ? [h('h3', {}, 'Your requests')] : []),
    ...r.requests.map((q) => h('div', { class: 'request' }, h('div', {}, h('strong', {}, OFFERS[q.offer]?.name || q.offer), h('small', {}, `${q.protocol}${q.address ? ` · ${q.address}` : ''} · ${when(q.created_at)}`)), h('span', { class: `status${q.status === 'installed' ? ' connected' : ''}` }, REQ_STATUS[q.status] || q.status))));
}

/* ---------- short-lets ---------- */
const STATE_LABEL = { occupied: 'Guest in', cleaning: 'Cleaning', ready: 'Ready' };
async function addDemoUnit() {
  const n = S.units.length + 1;
  const r = await api('POST', '/homes', { name: `Demo apartment ${n}`, kind: 'unit', virtual: true });
  const ov = await api('GET', '/me/overview'); S.homes = ov.homes; paintHomeSelect();
  S.unitId = r.home.id;
  toast('Demo unit added. Create a booking to try a stay.');
  loadUnits();
}
$('#add-unit').addEventListener('click', () => addDemoUnit().catch((e) => toast(e.message, true)));
$('#add-unit-2').addEventListener('click', () => addDemoUnit().catch((e) => toast(e.message, true)));

async function loadUnits() {
  const [p, cl] = await Promise.all([api('GET', '/properties'), api('GET', '/cleaners')]);
  S.units = p.units; S.cleaners = cl.cleaners;
  const count = (s) => p.units.filter((u) => u.state === s).length;
  $('#s-units').textContent = p.units.length; $('#s-units-note').textContent = p.units.length ? 'On this account' : 'Add one to try';
  $('#s-in').textContent = count('occupied'); $('#s-cleaning').textContent = count('cleaning'); $('#s-ready').textContent = count('ready');
  $('#units-empty').hidden = !!p.units.length; $('#stay-grid').hidden = !p.units.length;
  if (!p.units.length) return;
  if (!p.units.some((u) => u.id === S.unitId)) S.unitId = p.units[0].id;
  $('#unit-list').replaceChildren(...p.units.map((u) => {
    const b = u.current || u.next;
    const note = u.current?.status === 'checked_in' ? `${u.current.guest_name} · until ${when(u.current.check_out)}` : u.current?.status === 'cleaning' ? `${u.cleaner?.name || 'Cleaner'} is cleaning` : b ? `${b.guest_name} · ${when(b.check_in)}` : 'No upcoming bookings';
    return h('button', { class: `unit${u.id === S.unitId ? ' active' : ''}`, role: 'listitem', onclick: () => { S.unitId = u.id; loadUnits(); } },
      h('div', {}, h('strong', {}, u.name), h('small', {}, note)), h('i', { class: 'state', dataset: { state: u.state } }, STATE_LABEL[u.state]));
  }));
  await loadUnit();
}

async function loadUnit() {
  const u = S.units.find((x) => x.id === S.unitId);
  const [stay, detail] = await Promise.all([api('GET', `/homes/${u.id}/stay`), api('GET', `/homes/${u.id}`)]);
  const live = stay.bookings.find((b) => ['checked_in', 'cleaning'].includes(b.status)) || stay.bookings.find((b) => b.status === 'upcoming') || stay.bookings[0];
  $('#unit-name').textContent = u.name;
  $('#unit-sub').textContent = live ? `${live.guest_name} · ${when(live.check_in)} to ${when(live.check_out)}` : 'No bookings yet';
  $('#stay-status').textContent = live ? ({ upcoming: 'Booked', checked_in: 'Guest in', cleaning: live.cleaning_started_at ? 'Cleaning' : 'Checked out', done: 'Ready', no_show: 'No-show', cancelled: 'Cancelled' }[live.status]) : 'Ready';
  $('#stay-status').classList.toggle('connected', !live || live.status === 'done');
  const reached = !live ? -1 : { upcoming: -1, checked_in: 0, cleaning: live.cleaning_started_at ? 2 : 1, done: 3 }[live.status] ?? -1;
  $$('#stay-steps li').forEach((li, i) => { li.classList.toggle('done', i <= reached); li.classList.toggle('current', i === reached + 1); });

  const ds = detail.devices;
  const door = ds.find((d) => d.kind === 'lock'), ac = ds.find((d) => d.kind === 'ac');
  const lightsOn = ds.filter((d) => (d.kind === 'light' || d.kind === 'dimmer') && d.state.on);
  const set = (id, v) => { const el = $('#' + id); if (el.textContent !== v && el.textContent !== '–') { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); } el.textContent = v; };
  set('b-door', door ? door.summary.replace(/^./, (c) => c.toUpperCase()) : 'No lock');
  set('b-lights', lightsOn.length ? `${lightsOn.length} on` : 'All off');
  set('b-ac', ac ? ac.summary.replace(/^./, (c) => c.toUpperCase()) : 'No AC');
  const gc = live?.codes?.filter((c) => c.holder === 'guest').at(-1), cc = live?.codes?.filter((c) => c.holder === 'cleaner').at(-1);
  set('b-guest', gc ? (gc.active ? `${gc.code} · until ${when(gc.ends_at)}` : 'Ended') : 'None');
  set('b-cleaner', cc ? (cc.active ? `${cc.code} · until ${when(cc.ends_at)}` : 'Ended') : 'Not needed yet');

  // cleaner settings
  $('#cleaner-select').replaceChildren(h('option', { value: '' }, 'No cleaner'), ...S.cleaners.map((c) => h('option', { value: c.id, selected: c.id === stay.settings.cleanerId }, c.name)));
  $('#cleaning-hours').value = stay.settings.cleaningHours;
  const cur = S.cleaners.find((c) => c.id === stay.settings.cleanerId);
  $('#cleaner-note').textContent = cur ? `${cur.name} joins by sending ${cur.join_code} to Rudi${cur.phone ? ', or just messages from their WhatsApp number' : ''}.` : 'Add your cleaner so Rudi can text them when a unit is free.';

  // booking actions
  const box = $('#booking-box');
  if (live && ['upcoming', 'checked_in', 'cleaning'].includes(live.status)) {
    const links = [live.joinLinks?.whatsapp && h('a', { href: live.joinLinks.whatsapp, target: '_blank', rel: 'noopener' }, 'WhatsApp link'), live.joinLinks?.telegram && h('a', { href: live.joinLinks.telegram, target: '_blank', rel: 'noopener' }, 'Telegram link')].filter(Boolean);
    box.replaceChildren(h('div', { class: 'join' },
      h('div', {}, h('span', {}, 'Guest joins with'), h('strong', { class: 'code' }, live.join_code), links.length ? h('small', {}, ...links.flatMap((l, i) => (i ? [' · ', l] : [l]))) : h('small', {}, 'Share this code with the guest. They send it to Rudi on WhatsApp or Telegram.')),
      h('div', { class: 'join-actions' },
        live.status === 'upcoming' ? h('button', { class: 'secondary', onclick: () => bookingAction(live.id, 'check-in') }, 'Check in now') : null,
        live.status === 'checked_in' ? h('button', { class: 'primary', onclick: () => bookingAction(live.id, 'check-out') }, 'Check out now') : null,
        live.status === 'upcoming' ? h('button', { class: 'text-button', onclick: () => bookingAction(live.id, 'cancel') }, 'Cancel booking') : null)));
  } else box.replaceChildren();
  S.liveBooking = live;
  $('#sim-form').hidden = !live || !['upcoming', 'checked_in', 'cleaning'].includes(live.status);

  // default booking times: check-in now, check-out tomorrow 11:00
  const f = $('#booking-form');
  if (!f.checkIn.value) {
    const pad = (d) => new Date(d - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const out = new Date(); out.setDate(out.getDate() + 1); out.setHours(11, 0, 0, 0);
    f.checkIn.value = pad(Date.now()); f.checkOut.value = pad(out.getTime());
  }
  await loadStayLog(u.id);
}

async function loadStayLog(homeId) {
  const r = await api('GET', `/homes/${homeId}/messages?limit=40`);
  const name = (a) => a === 'rudi' ? 'Rudi' : a.startsWith('guest:') ? 'Guest' : a.startsWith('cleaner:') ? 'Cleaner' : 'You';
  const log = $('#stay-log');
  log.replaceChildren(...(r.messages.length ? r.messages.map((m) => h('p', {}, h('time', {}, time(m.at)), `${name(m.actor)}: ${m.text.replace(/^\[tap\] /, 'tapped ')}`)) : [h('p', { class: 'muted' }, 'Messages with the guest and cleaner show up here.')]));
  log.scrollTop = log.scrollHeight;
}

async function bookingAction(id, action) {
  try { await api('POST', `/bookings/${id}/${action}`, {}); toast(action === 'check-out' ? 'Checked out. The cleaner has been told.' : action === 'check-in' ? 'Checked in.' : 'Booking cancelled.'); }
  catch (e) { toast(e.message, true); }
  loadUnits();
}

$('#booking-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target; $('#booking-error').textContent = '';
  try {
    await api('POST', `/homes/${S.unitId}/bookings`, {
      guestName: f.guestName.value.trim(), guestPhone: f.guestPhone.value.trim() || undefined,
      checkIn: new Date(f.checkIn.value).getTime(), checkOut: new Date(f.checkOut.value).getTime(),
    });
    f.guestName.value = ''; f.guestPhone.value = '';
    toast('Booking created. Share the STAY code with your guest.');
    loadUnits();
  } catch (err) { $('#booking-error').textContent = err.message; }
});
$('#sim-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, text = f.text.value.trim();
  if (!text || !S.liveBooking) return;
  f.text.value = '';
  try { await api('POST', `/bookings/${S.liveBooking.id}/simulate`, { as: f.as.value, text }); }
  catch (err) { toast(err.message, true); }
  loadUnits();
});
$('#cleaner-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const r = await api('POST', '/cleaners', { name: f.name.value.trim(), phone: f.phone.value.trim() || undefined });
    await api('PATCH', `/homes/${S.unitId}/stay`, { cleanerId: r.cleaner.id });
    f.reset(); toast(`${r.cleaner.name} added to this unit.`); loadUnits();
  } catch (err) { toast(err.message, true); }
});
$('#cleaner-select').addEventListener('change', (e) => api('PATCH', `/homes/${S.unitId}/stay`, { cleanerId: e.target.value || null }).then(loadUnits).catch((err) => toast(err.message, true)));
$('#cleaning-hours').addEventListener('change', (e) => api('PATCH', `/homes/${S.unitId}/stay`, { cleaningHours: Math.max(1, Math.min(24, +e.target.value || 4)) }).then(() => toast('Cleaning window saved.')).catch((err) => toast(err.message, true)));

/* ---------- connections ---------- */
async function loadConnections() {
  const [c, info] = await Promise.all([api('GET', '/me/connections'), api('GET', '/channels/info')]);
  S.channels = info;
  for (const card of $$('[data-channel]')) {
    const ch = card.dataset.channel, links = c.connections.filter((x) => x.channel === ch), enabled = info[ch]?.enabled;
    const st = $('[data-status]', card);
    st.textContent = links.length ? 'Connected' : enabled ? 'Not connected' : 'Coming soon';
    st.classList.toggle('connected', !!links.length);
    $('[data-links]', card).replaceChildren(...links.map((l) => h('div', { class: 'connection-detail' }, h('span', {}, l.display || 'Linked chat'), h('button', { class: 'text-button', onclick: () => unlink(l.id) }, 'Disconnect'))));
    const btn = $('[data-connect]', card);
    btn.disabled = !enabled;
    btn.textContent = links.length ? 'Link another chat' : `Connect ${ch === 'whatsapp' ? 'WhatsApp' : 'Telegram'}`;
    btn.onclick = () => pair(ch);
  }
  if (S.homeId) {
    const d = await api('GET', `/homes/${S.homeId}`);
    $('#hub-home').textContent = d.home.name;
    $('#hub-status').textContent = d.hub.connected ? 'Connected' : d.hub.paired ? 'Offline' : 'Not paired';
    $('#hub-status').classList.toggle('connected', d.hub.connected);
    $('#hub-seen').textContent = d.hub.lastSeenAt ? when(d.hub.lastSeenAt) : 'Never';
    $('#pair-hub').textContent = d.hub.paired ? 'Pair again' : 'Pair a hub';
    $('#tuya-status').textContent = d.tuya.linked ? 'Linked' : d.tuya.available ? 'Not linked' : 'Coming soon';
    $('#tuya-status').classList.toggle('connected', d.tuya.linked);
    $$('#tuya-form input, #tuya-form button').forEach((x) => { x.disabled = !d.tuya.available; });
  }
}
async function unlink(id) {
  try { await api('DELETE', `/me/connections/${id}`); toast('Disconnected.'); } catch (e) { toast(e.message, true); }
  loadConnections();
}
async function pair(ch) {
  try {
    const r = await api('POST', '/me/link-code');
    const info = S.channels?.[ch] || {};
    const link = ch === 'telegram' && info.username ? `https://t.me/${info.username}?start=${r.code}` : ch === 'whatsapp' && info.number ? `https://wa.me/${info.number.replace(/\D/g, '')}?text=${encodeURIComponent(r.code)}` : null;
    openModal(h('div', {},
      h('div', { class: `channel-logo ${ch}` }, ch === 'whatsapp' ? 'WA' : 'TG'),
      h('h2', { id: 'modal-title' }, `Connect ${ch === 'whatsapp' ? 'WhatsApp' : 'Telegram'}`),
      h('p', {}, ch === 'whatsapp' ? `Send this code to Rudi on WhatsApp${info.number ? ` (${info.number})` : ''}. It expires in 15 minutes.` : `Send this code to ${info.username ? '@' + info.username : 'the Rudi bot'} on Telegram. It expires in 15 minutes.`),
      h('div', { class: 'pair-code' }, r.code),
      link ? h('a', { class: 'primary full button-link', href: link, target: '_blank', rel: 'noopener' }, `Open ${ch === 'whatsapp' ? 'WhatsApp' : 'Telegram'}`) : null,
      h('button', { class: 'secondary full', onclick: async () => { closeModal(); await loadConnections(); } }, 'I sent the code'),
      h('small', {}, 'Never send this code to anyone else.')));
  } catch (e) { toast(e.message, true); }
}
$('#pair-hub').addEventListener('click', () => ask('Pair a Rudi Local hub with this home? Any hub paired before stops working.', async () => {
  try {
    const r = await api('POST', `/homes/${S.homeId}/hub/token`);
    openModal(h('div', {}, h('h2', { id: 'modal-title' }, 'Hub token'),
      h('p', {}, 'Put this in the hub’s .env file as RUDI_HUB_TOKEN, with RUDI_URL set to the address below. It is shown only once.'),
      h('div', { class: 'pair-code small' }, r.token), h('div', { class: 'connection-detail' }, h('span', {}, 'RUDI_URL'), h('strong', {}, r.connectUrl)),
      h('button', { class: 'primary full', onclick: () => { navigator.clipboard?.writeText(r.token); toast('Token copied.'); } }, 'Copy token')));
    loadConnections();
  } catch (e) { toast(e.message, true); }
}));
$('#tuya-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { const r = await api('POST', `/homes/${S.homeId}/tuya/link`, { tuyaUid: e.target.tuyaUid.value.trim() }); toast(`Found ${r.found} devices, added ${r.added}.`); loadConnections(); }
  catch (err) { toast(err.message, true); }
});

/* ---------- plan ---------- */
async function loadPlan() {
  const [cr] = await Promise.all([api('GET', '/me/credits')]);
  const cur = S.homes.find((x) => x.id === S.homeId);
  $('#plan-name').textContent = cur?.kind === 'unit' ? 'Rudi for Properties' : 'Rudi Connect';
  $('#plan-credits').textContent = cr.monthly ? `${fmt(cr.monthly)} credits every month` : 'Welcome credits to try Rudi';
  $('#plan-balance').textContent = fmt(cr.balance);
  const used = (cr.last30Days || []).reduce((s, r) => s + (r.credits || 0), 0);
  $('#plan-delta').textContent = cr.monthly ? `${Math.round((used / cr.monthly) * 100)}% used` : '';
  $('#plan-meter').style.width = `${Math.min(100, cr.monthly ? (cr.balance / cr.monthly) * 100 : cr.balance > 0 ? 100 : 0)}%`;
  const row = (e) => (cr.last30Days || []).find((r) => r.engine === e) || { turns: 0 };
  $('#u-rules').textContent = fmt(row('rules').turns); $('#u-ai').textContent = fmt(row('claude').turns); $('#u-credits').textContent = fmt(used);
}
$('#more-credits').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  try {
    await api('POST', '/setup-requests', { offer: S.homes.find((x) => x.id === S.homeId)?.kind === 'unit' ? 'properties' : 'connect', protocol: 'More credits', notes: 'Asked for more credits from the console.' });
    btn.textContent = 'Request sent'; btn.disabled = true;
  } catch (err) { toast(err.message, true); }
});

/* ---------- notifications ---------- */
async function loadNotes() {
  const r = await api('GET', '/me/notifications').catch(() => ({ notifications: [] }));
  const seen = +localStorage.getItem('rudiNotesSeen') || 0;
  $('#bell-dot').hidden = !r.notifications.some((n) => n.created_at > seen);
  $('#notes-list').replaceChildren(...(r.notifications.length ? r.notifications.slice(0, 15).map((n) => h('div', { class: 'note' }, h('strong', {}, n.title), n.body && n.body !== n.title ? h('p', {}, n.body) : null, h('small', {}, when(n.created_at)))) : [h('p', { class: 'muted' }, 'Nothing yet.')]));
}
$('#bell').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#notes').hidden = !$('#notes').hidden;
  localStorage.setItem('rudiNotesSeen', Date.now()); $('#bell-dot').hidden = true;
});

/* ---------- modal ---------- */
const modal = $('#modal');
function openModal(content) { $('#modal-body').replaceChildren(content); modal.classList.add('open'); modal.setAttribute('aria-hidden', 'false'); $('button, a', $('#modal-body'))?.focus(); }
function closeModal() { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
$('.modal-close').addEventListener('click', closeModal);
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/* ---------- live refresh: changes from WhatsApp, Telegram or the hub show up without reloading ---------- */
setInterval(() => {
  if (!S.me || document.hidden) return;
  const v = route();
  if (v === 'overview' && S.homeId) loadThread().then(() => api('GET', `/homes/${S.homeId}`)).then((d) => d && paintDevices(d.devices)).catch(() => {});
  if (v === 'properties' && S.unitId) loadUnit().catch(() => {});
  loadNotes();
}, 6000);

/* ---------- go ---------- */
if (token) start().catch(() => { $('#auth').hidden = false; });
else $('#auth').hidden = false;
