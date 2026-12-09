/* Rudi growth admin: founders only. Static, no build. Signs in against the Rudi API with an admin account. */
(() => {
const API = (localStorage.getItem('rudiApi') || window.RUDI_API || 'http://localhost:4460').replace(/\/+$/, '');
const TOKEN_KEY = 'rudiAdminToken';
let token = localStorage.getItem(TOKEN_KEY);
let me = null, team = [];

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const naira = kobo => '₦' + Math.round((kobo || 0) / 100).toLocaleString('en-NG');
const fmtDate = t => t ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const fmtDateTime = t => t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
const sum = rows => (rows || []).reduce((a, r) => a + r.n, 0);
const label = s => { const t = String(s || '').replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };

const SEGMENTS = { hosts: 'Hosts and property managers', developers: 'Developers', partners: 'Partners and resellers' };
const STATUSES = ['new', 'contacted', 'replied', 'interested', 'waitlisted', 'customer', 'not_interested', 'unsubscribed', 'bounced'];
const OUTCOMES = ['sent', 'no_answer', 'replied', 'interested', 'not_interested', 'bounced', 'unsubscribed'];
const COUNTRIES = ['Nigeria', 'Ghana', 'Rwanda', 'South Africa'];
const SOURCES = ['site', 'cold_email', 'call', 'referral', 'social'];
const OFFERS = { connect: 'Rudi Connect', starter_kit: 'Rudi Starter Kit', properties: 'Rudi for Properties' };
const KINDS = { setup_fee: 'Setup fee', monthly: 'Monthly', hardware: 'Hardware' };
const COLORS = ['#0A0C0F', '#FFB86B', '#66707A', '#B9FF45', '#C8CEC5'];

function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 3500);
}

async function api(path, { method = 'GET', json, text, raw } = {}) {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (text !== undefined) { headers['content-type'] = 'text/csv'; body = text; }
  let res;
  try { res = await fetch(API + path, { method, headers, body }); }
  catch { throw new Error('Cannot reach the API at ' + API + '. Is it running?'); }
  if (res.status === 401 && path !== '/auth/login') { signOut(); throw new Error('Please sign in again.'); }
  if (raw) { if (!res.ok) throw new Error('Request failed (' + res.status + ')'); return res; }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || ('Request failed (' + res.status + ')'));
  return data;
}
const G = '/admin/growth';

async function download(path, name) {
  try {
    const res = await api(path, { raw: true });
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) { toast(e.message, true); }
}

/* ---------------- sign in ---------------- */
function showLogin() { $('#app').hidden = true; $('#login').hidden = false; $('#api-base').textContent = API; }
function signOut() { token = null; localStorage.removeItem(TOKEN_KEY); showLogin(); }
$('#logout').onclick = async () => { try { await api('/auth/logout', { method: 'POST', json: {} }); } catch {} signOut(); };
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget, err = $('#login-err'); err.textContent = '';
  try {
    const r = await api('/auth/login', { method: 'POST', json: { email: f.email.value.trim(), password: f.password.value, ...(f.code.value.trim() ? { code: f.code.value.trim() } : {}) } });
    if (!r.token) throw new Error(r.error?.message || 'Sign in failed.');
    token = r.token;
    if (r.user.role !== 'admin') { token = null; throw new Error('This area is for the founders only.'); }
    localStorage.setItem(TOKEN_KEY, token); f.password.value = '';
    await boot();
  } catch (x) { err.textContent = x.message; }
});

async function boot() {
  try {
    me = (await api('/auth/me')).user;
    if (me.role !== 'admin') throw new Error('Founders only.');
    team = (await api(G + '/team')).team;
  } catch (e) { if (token) toast(e.message, true); signOut(); return; }
  $('#who-name').textContent = me.name;
  $('#login').hidden = true; $('#app').hidden = false;
  route();
}

/* ---------------- charts (plain SVG) ---------------- */
const chart = {
  bars(items, { w = 520, h = 220, color = COLORS[0], fmt = v => v } = {}) {
    if (!items.length) return '<p class="empty">Nothing to show yet.</p>';
    const max = Math.max(...items.map(i => i.value), 1), pad = 28, bw = Math.min(56, (w - pad * 2) / items.length - 10);
    const step = (w - pad * 2) / items.length;
    const bars = items.map((it, i) => {
      const bh = Math.round((h - 56) * it.value / max), x = pad + i * step + (step - bw) / 2, y = h - 28 - bh;
      return `<rect x="${x}" y="${y}" width="${bw}" height="${Math.max(bh, 1)}" rx="5" fill="${it.color || color}"/>
        <text class="val" x="${x + bw / 2}" y="${y - 6}" text-anchor="middle">${esc(fmt(it.value))}</text>
        <text x="${x + bw / 2}" y="${h - 10}" text-anchor="middle">${esc(it.label)}</text>`;
    }).join('');
    return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Bar chart"><line x1="${pad}" x2="${w - pad}" y1="${h - 28}" y2="${h - 28}" stroke="#DFE3DC"/>${bars}</svg>`;
  },
  hbars(items, { w = 520, fmt = v => v } = {}) {
    if (!items.length) return '<p class="empty">Nothing to show yet.</p>';
    const max = Math.max(...items.map(i => i.value), 1), rh = 34, lw = 130, h = items.length * rh + 6;
    const rows = items.map((it, i) => {
      const bw = Math.round((w - lw - 70) * it.value / max), y = i * rh + 4;
      return `<text x="0" y="${y + 18}">${esc(it.label)}</text>
        <rect x="${lw}" y="${y + 4}" width="${Math.max(bw, 2)}" height="18" rx="5" fill="${it.color || COLORS[0]}"/>
        <text class="val" x="${lw + bw + 8}" y="${y + 18}">${esc(fmt(it.value))}</text>`;
    }).join('');
    return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Bar chart">${rows}</svg>`;
  },
  funnel(stages, { w = 520 } = {}) {
    const max = Math.max(...stages.map(s => s.n), 1), rh = 40, h = stages.length * rh;
    const rows = stages.map((s, i) => {
      const bw = Math.max(Math.round((w - 200) * s.n / max), 3), y = i * rh;
      const prev = i ? stages[i - 1].n : 0, pct = i && prev ? Math.round(s.n / prev * 100) + '% of ' + stages[i - 1].stage.toLowerCase() : '';
      return `<text x="0" y="${y + 24}">${esc(s.stage)}</text>
        <rect x="100" y="${y + 6}" width="${bw}" height="26" rx="6" fill="${i === stages.length - 1 ? '#B9FF45' : '#0A0C0F'}" ${i === stages.length - 1 ? 'stroke="#0A0C0F"' : ''}/>
        <text class="val" x="${108 + bw}" y="${y + 24}">${s.n}</text>
        <text x="${w}" y="${y + 24}" text-anchor="end">${esc(pct)}</text>`;
    }).join('');
    return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Funnel from leads to paying customers">${rows}</svg>`;
  },
  stacked(days, founders, { w = 520, h = 230 } = {}) {
    if (!days.length) return '<p class="empty">No outreach logged yet.</p>';
    const totals = days.map(d => founders.reduce((a, f) => a + (d.by[f] || 0), 0)), max = Math.max(...totals, 1), pad = 26;
    const step = (w - pad * 2) / days.length, bw = Math.min(26, step - 4);
    const bars = days.map((d, i) => {
      let y = h - 30; const x = pad + i * step + (step - bw) / 2;
      const segs = founders.map((f, k) => { const bh = Math.round((h - 60) * (d.by[f] || 0) / max); y -= bh; return bh ? `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="${COLORS[k % 2]}"/>` : ''; }).join('');
      return segs + (i % Math.ceil(days.length / 7) === 0 ? `<text x="${x + bw / 2}" y="${h - 12}" text-anchor="middle">${esc(d.label)}</text>` : '') + `<text class="val" x="${x + bw / 2}" y="${y - 4}" text-anchor="middle">${totals[i] || ''}</text>`;
    }).join('');
    const legend = founders.map((f, k) => `<span><i style="background:${COLORS[k % 2]}"></i>${esc(f)}</span>`).join('');
    return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Touches per founder per day"><line x1="${pad}" x2="${w - pad}" y1="${h - 30}" y2="${h - 30}" stroke="#DFE3DC"/>${bars}</svg><div class="legend">${legend}</div>`;
  },
};

/* ---------------- router ---------------- */
const views = { overview, leads, pipeline, mail, waitlist, revenue };
function route() {
  const name = (location.hash.slice(1).split('/')[0]) || 'overview';
  const v = views[name] ? name : 'overview';
  $$('#nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + v));
  $('#main').innerHTML = '<p class="muted">Loading...</p>';
  Promise.resolve(views[v]($('#main'))).catch(e => { $('#main').innerHTML = `<p class="err">${esc(e.message)}</p>`; });
}
addEventListener('hashchange', () => { if (token) route(); });

const head = (title, sub, actions = '') => `<div class="head"><div><h1>${esc(title)}</h1><p class="muted">${esc(sub)}</p></div><div class="actions">${actions}</div></div>`;
const statusPill = s => `<span class="pill ${s === 'interested' || s === 'customer' ? 'hot' : s === 'replied' || s === 'waitlisted' ? 'warm' : ['bounced', 'unsubscribed', 'not_interested'].includes(s) ? 'bad' : ''}">${esc(label(s))}</span>`;
const options = (list, sel, all) => (all ? `<option value="">${esc(all)}</option>` : '') + list.map(o => { const [v, l] = Array.isArray(o) ? o : [o, label(o)]; return `<option value="${esc(v)}" ${String(v) === String(sel) ? 'selected' : ''}>${esc(l)}</option>`; }).join('');

/* ---------------- overview ---------------- */
let overviewCountry = '';
async function overview(el) {
  const m = await api(G + '/metrics' + (overviewCountry ? '?country=' + encodeURIComponent(overviewCountry) : ''));
  const days = [...new Set(m.touches.perFounderPerDay.map(r => r.day))].sort();
  const founders = [...new Set(m.touches.perFounderPerDay.map(r => r.founder))];
  const dayData = days.map(d => ({ label: d.slice(5), by: Object.fromEntries(m.touches.perFounderPerDay.filter(r => r.day === d).map(r => [r.founder, r.n])) }));
  const weeks = [...new Set(m.touches.perFounderPerWeek.map(r => r.week))].sort();
  const weekRows = founders.map(f => `<tr><td>${esc(f)}</td>${weeks.slice(-6).map(w => `<td class="num">${m.touches.perFounderPerWeek.find(r => r.week === w && r.founder === f)?.n || 0}</td>`).join('')}</tr>`).join('');
  el.innerHTML = head('Overview', 'The whole funnel, from a name on a list to a paying customer.', `<label>Country<select id="ov-country">${options(COUNTRIES, overviewCountry, 'All countries')}</select></label><button class="btn" id="refresh">Refresh</button>`) + `
  <div class="cards">
    <div class="card stat"><b>${m.leads.total}</b><span>Leads found</span></div>
    <div class="card stat"><b>${sum(m.leads.foundToday)}</b><span>Found today</span></div>
    <div class="card stat"><b>${sum(m.leads.foundThisWeek)}</b><span>Found in the last 7 days</span></div>
    <div class="card stat"><b>${m.rates.contacted}</b><span>Contacted</span></div>
    <div class="card stat"><b>${m.rates.replyRate}%</b><span>Reply rate</span></div>
    <div class="card stat"><b>${m.rates.interestRate}%</b><span>Interest rate</span></div>
    <div class="card stat"><b>${m.waitlist.total}</b><span>On the waitlist (${m.waitlist.fromLeads} from leads)</span></div>
    <div class="card stat accent"><b>${naira(m.revenue.totalKobo)}</b><span>Revenue recorded</span></div>
  </div>
  ${m.touches.followUpsDue ? `<div class="note"><b>${m.touches.followUpsDue}</b> follow-up${m.touches.followUpsDue > 1 ? 's' : ''} due. <a href="#leads" id="goto-due">See them</a></div>` : ''}
  <div class="grid2">
    <div class="card chart"><h2>Funnel</h2>${chart.funnel(m.funnel)}<p class="muted small">Lead to waitlist ${m.conversion.leadToWaitlist}%. Waitlist to paying ${m.conversion.waitlistToPaying}%. Lead to paying ${m.conversion.leadToPaying}%.</p></div>
    ${overviewCountry ? '' : `<div class="card chart"><h2>Leads by country</h2>${chart.hbars(m.leads.byCountry.map(r => ({ label: r.country, value: r.n })))}
      <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Country</th><th class="num">Today</th><th class="num">7 days</th></tr></thead><tbody>${COUNTRIES.map(c => `<tr><td>${esc(c)}</td><td class="num">${(m.leads.foundToday.find(r => r.country === c) || {}).n || 0}</td><td class="num">${(m.leads.foundThisWeek.find(r => r.country === c) || {}).n || 0}</td></tr>`).join('')}</tbody></table></div></div>`}
    <div class="card chart"><h2>Leads by segment</h2>${chart.hbars(m.leads.bySegment.map(r => ({ label: SEGMENTS[r.segment] || r.segment, value: r.n })))}</div>
    <div class="card chart"><h2>Outreach per founder, last 14 days</h2>${chart.stacked(dayData, founders)}</div>
    <div class="card chart"><h2>Waitlist by source</h2>${chart.hbars(m.waitlist.bySource.map(r => ({ label: label(r.source), value: r.n, color: r.source === 'cold_email' ? '#FFB86B' : '#0A0C0F' })))}</div>
    <div class="card chart"><h2>Lead status</h2>${chart.hbars(m.leads.byStatus.map(r => ({ label: label(r.status), value: r.n })))}</div>
    <div class="card chart"><h2>Revenue by month</h2>${chart.bars(m.revenue.byMonth.map(r => ({ label: r.month, value: Math.round(r.kobo / 100) })), { fmt: v => '₦' + v.toLocaleString('en-NG'), color: '#FFB86B' })}</div>
  </div>
  <div class="card"><h2>Touches per founder per week</h2>${founders.length ? `<div class="table-wrap"><table><thead><tr><th>Founder</th>${weeks.slice(-6).map(w => `<th class="num">${esc(w)}</th>`).join('')}</tr></thead><tbody>${weekRows}</tbody></table></div>` : '<p class="empty">No outreach logged yet.</p>'}</div>
  <div class="card" style="margin-top:14px"><h2>Mail today</h2><p>${m.mail.sentToday} of ${m.mail.dailyCap} sent. ${m.mail.queued} queued. ${m.mail.suppressed} addresses suppressed.</p></div>`;
  $('#refresh').onclick = route;
  $('#ov-country').onchange = e => { overviewCountry = e.target.value; route(); };
  const due = $('#goto-due'); if (due) due.onclick = () => { leadFilters.due = '1'; };
}

/* ---------------- leads ---------------- */
let leadFilters = { country: '', segment: '', status: '', city: '', assigned: '', q: '', has: '', due: '', untouched: '' };
let leadPage = 0;
const PAGE = 50;

async function leads(el) {
  const qs = () => new URLSearchParams({ ...Object.fromEntries(Object.entries(leadFilters).filter(([, v]) => v)), limit: PAGE, offset: leadPage * PAGE }).toString();
  const render = async () => {
    const r = await api(G + '/leads?' + qs());
    $('#lead-rows').innerHTML = r.leads.map(l => `<tr class="click" data-id="${esc(l.id)}">
      <td><b>${esc(l.company || l.name)}</b>${l.company && l.name ? `<br><span class="muted">${esc(l.name)}${l.role ? ', ' + esc(l.role) : ''}</span>` : ''}</td>
      <td>${esc(SEGMENTS[l.segment] || l.segment)}</td><td>${esc(l.city || '')}<br><span class="muted small">${esc(l.country || '')}</span></td>
      <td>${l.email ? esc(l.email) : '<span class="muted">none</span>'}<br><span class="muted">${esc(l.phone || '')}</span></td>
      <td>${statusPill(l.status)}</td><td>${esc(l.assigned_name || '')}</td>
      <td>${l.touch_count || 0}${l.next_follow_up ? `<br><span class="muted small">follow up ${esc(fmtDate(l.next_follow_up))}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No leads match.</td></tr>';
    const pages = Math.max(1, Math.ceil(r.total / PAGE));
    $('#lead-pager').innerHTML = `<span>${r.total} lead${r.total === 1 ? '' : 's'}. Page ${leadPage + 1} of ${pages}</span><button class="btn small" id="prev" ${leadPage ? '' : 'disabled'}>Previous</button><button class="btn small" id="next" ${leadPage + 1 < pages ? '' : 'disabled'}>Next</button>`;
    $('#prev').onclick = () => { leadPage--; render(); }; $('#next').onclick = () => { leadPage++; render(); };
    $$('#lead-rows tr.click').forEach(tr => tr.onclick = () => openLead(tr.dataset.id, render));
  };
  el.innerHTML = head('Leads', 'Publicly listed contacts. Call, email, log what happened.', `
    <button class="btn" id="imp">Import CSV</button><input type="file" id="imp-file" accept=".csv,text/csv" hidden>
    <button class="btn" id="auto">Split unassigned between us</button>
    <button class="btn" id="exp">Export leads</button><button class="btn" id="exp-t">Export touches</button>`) + `
  <form class="filters" id="filters">
    <label class="grow">Search<input name="q" value="${esc(leadFilters.q)}" placeholder="Name, company, email, phone"></label>
    <label>Country<select name="country">${options(COUNTRIES, leadFilters.country, 'All')}</select></label>
    <label>Segment<select name="segment">${options(Object.entries(SEGMENTS), leadFilters.segment, 'All')}</select></label>
    <label>Status<select name="status">${options(STATUSES, leadFilters.status, 'All')}</select></label>
    <label>City<select name="city">${options(['Lagos', 'Abuja', 'Port Harcourt', 'Accra', 'Kumasi', 'Kigali', 'Cape Town', 'Johannesburg', 'Durban'], leadFilters.city, 'All')}</select></label>
    <label>Owner<select name="assigned">${options([['none', 'Unassigned'], ...team.map(t => [t.id, t.name])], leadFilters.assigned, 'Anyone')}</select></label>
    <label>Has<select name="has">${options([['email', 'Email'], ['phone', 'Phone']], leadFilters.has, 'Anything')}</select></label>
    <label>Show<select name="view">${options([['untouched', 'Not yet contacted'], ['due', 'Follow-up due']], leadFilters.due ? 'due' : leadFilters.untouched ? 'untouched' : '', 'All')}</select></label>
  </form>
  <div class="table-wrap"><table><thead><tr><th>Lead</th><th>Segment</th><th>Location</th><th>Contact</th><th>Status</th><th>Owner</th><th>Touches</th></tr></thead><tbody id="lead-rows"></tbody></table></div>
  <div class="pager" id="lead-pager"></div>`;
  const f = $('#filters');
  const apply = () => { leadFilters = { q: f.q.value.trim(), country: f.country.value, segment: f.segment.value, status: f.status.value, city: f.city.value, assigned: f.assigned.value, has: f.has.value, due: f.view.value === 'due' ? '1' : '', untouched: f.view.value === 'untouched' ? '1' : '' }; leadPage = 0; render().catch(e => toast(e.message, true)); };
  f.addEventListener('change', apply); f.addEventListener('submit', e => { e.preventDefault(); apply(); });
  let t; f.q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(apply, 300); });
  $('#exp').onclick = () => download(G + '/export/leads.csv?' + qs().replace(/limit=\d+&offset=\d+/, ''), 'leads.csv');
  $('#exp-t').onclick = () => download(G + '/export/touches.csv', 'touches.csv');
  $('#imp').onclick = () => $('#imp-file').click();
  $('#imp-file').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try { const r = await api(G + '/leads/import', { method: 'POST', text: await file.text() }); toast(`Added ${r.added}. Duplicates ${r.duplicates}, invalid ${r.invalid}, role inboxes ${r.roleInboxes}, opted out ${r.suppressed}.`); render(); }
    catch (x) { toast(x.message, true); }
  };
  $('#auto').onclick = async () => { try { const r = await api(G + '/leads/auto-assign', { method: 'POST', json: {} }); toast(`Assigned ${r.count} leads.`); render(); } catch (x) { toast(x.message, true); } };
  await render();
}

/* ---------------- lead drawer + call logging ---------------- */
function closeDrawer() { $('#drawer').hidden = true; }
$$('[data-close]').forEach(b => b.onclick = closeDrawer);
addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });

async function openLead(id, after) {
  const body = $('#drawer-body'); $('#drawer').hidden = false; body.innerHTML = '<p class="muted">Loading...</p>';
  const load = async () => {
    const r = await api(G + '/leads/' + id), l = r.lead;
    body.innerHTML = `
      <h2>${esc(l.company || l.name)}</h2>
      <p>${statusPill(l.status)} <span class="muted">${esc(SEGMENTS[l.segment] || l.segment)}${l.city ? ', ' + esc(l.city) : ''}${l.country ? ', ' + esc(l.country) : ''}</span></p>
      <section><dl class="kv">
        ${l.name ? `<dt>Name</dt><dd>${esc(l.name)}${l.role ? ', ' + esc(l.role) : ''}</dd>` : ''}
        <dt>Phone</dt><dd>${l.phone ? `<a href="tel:${esc(l.phone)}">${esc(l.phone)}</a> <button class="link" data-copy="${esc(l.phone)}" type="button">Copy</button>` : 'none'}</dd>
        <dt>Email</dt><dd>${l.email ? `<a href="mailto:${esc(l.email)}">${esc(l.email)}</a>${r.suppressed ? ' <span class="pill bad">Suppressed</span>' : ''}` : 'none'}</dd>
        <dt>Source</dt><dd>${l.source_url ? `<a href="${esc(l.source_url)}" target="_blank" rel="noopener noreferrer">${esc(l.source_url.replace(/^https?:\/\//, '').slice(0, 60))}</a>` : ''} <span class="muted">${esc(l.found_at || '')}</span></dd>
        <dt>Lead link</dt><dd><span class="muted small">?ref=${esc(l.code)}</span></dd>
        ${l.notes ? `<dt>Notes</dt><dd>${esc(l.notes)}</dd>` : ''}
        ${r.waitlist.length ? `<dt>Waitlist</dt><dd>Signed up via ${esc(label(r.waitlist[0].source))}</dd>` : ''}
      </dl></section>
      <section><h3>Owner and status</h3><div class="row">
        <label>Owner<select id="d-owner">${options([['', 'Unassigned'], ...team.map(t => [t.id, t.name])], l.assigned_to || '')}</select></label>
        <label>Status<select id="d-status">${options(STATUSES, l.status)}</select></label></div></section>
      <section><h3>Log a call or message</h3>
        <form id="touch-form" class="form">
          <div class="row">
            <label>Channel<select name="channel">${options(['call', 'whatsapp', 'email'], 'call')}</select></label>
            <label>What happened<select name="outcome">${options(OUTCOMES, 'no_answer')}</select></label></div>
          <label>Notes<textarea name="note" style="min-height:70px" placeholder="What they said, objections, who to ask for"></textarea></label>
          <label>Follow up on<input type="date" name="follow"></label>
          <button class="btn primary" type="submit">Save</button>
        </form></section>
      <section><h3>History</h3>${r.touches.length ? `<ul class="timeline">${r.touches.map(t => `<li><b>${esc(label(t.channel))}: ${esc(label(t.outcome))}</b>${t.note ? ' ' + esc(t.note) : ''}<small>${esc(t.by_name || 'System')}, ${esc(fmtDateTime(t.at))}${t.next_follow_up ? '. Follow up ' + esc(fmtDate(t.next_follow_up)) : ''}</small></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}</section>`;
    $('#d-owner').onchange = async e => { try { await api(`${G}/leads/${id}/assign`, { method: 'POST', json: { userId: e.target.value || null } }); toast('Owner saved.'); after?.(); } catch (x) { toast(x.message, true); } };
    $('#d-status').onchange = async e => { try { await api(`${G}/leads/${id}`, { method: 'PATCH', json: { status: e.target.value } }); toast('Status saved.'); after?.(); load(); } catch (x) { toast(x.message, true); } };
    $$('[data-copy]', body).forEach(b => b.onclick = () => { navigator.clipboard?.writeText(b.dataset.copy); toast('Copied.'); });
    $('#touch-form').addEventListener('submit', async e => {
      e.preventDefault(); const f = e.currentTarget;
      try {
        await api(`${G}/leads/${id}/touches`, { method: 'POST', json: { channel: f.channel.value, outcome: f.outcome.value, note: f.note.value.trim() || undefined, nextFollowUp: f.follow.value ? new Date(f.follow.value + 'T09:00:00+01:00').getTime() : null } });
        toast('Saved.'); after?.(); load();
      } catch (x) { toast(x.message, true); }
    });
  };
  try { await load(); } catch (e) { body.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

/* ---------------- pipeline ---------------- */
async function pipeline(el) {
  const cols = ['new', 'contacted', 'replied', 'interested', 'waitlisted', 'customer'];
  const data = await Promise.all(cols.map(s => api(`${G}/leads?status=${s}&limit=40`)));
  el.innerHTML = head('Pipeline', 'Where every lead stands. Open a card to log the next step.') + `<div class="board">${cols.map((s, i) => `
    <div class="col"><h3>${esc(label(s))} <span>${data[i].total}</span></h3>
    ${data[i].leads.map(l => `<button class="lead-card" data-id="${esc(l.id)}"><b>${esc(l.company || l.name)}</b><span>${esc(SEGMENTS[l.segment] || '')}${l.city ? ', ' + esc(l.city) : ''}${l.assigned_name ? ' · ' + esc(l.assigned_name) : ''}</span></button>`).join('') || '<p class="muted small">Empty</p>'}
    ${data[i].total > 40 ? `<p class="muted small">Showing 40 of ${data[i].total}. Use Leads to see all.</p>` : ''}</div>`).join('')}</div>`;
  $$('.lead-card').forEach(b => b.onclick = () => openLead(b.dataset.id, route));
}

/* ---------------- mail suite ---------------- */
let mailTab = 'templates';
async function mail(el) {
  const [st, os] = await Promise.all([api(G + '/mail/status'), api(G + '/outreach/status')]);
  el.innerHTML = head('Mail suite', 'Templates, sequences, the outbox and the opt-out list. Nothing sends unless you press Send.') + `
  ${st.provider === 'log' ? '<div class="note">No mail provider is set, so sending only logs to the server and delivers nothing. Set SMTP_URL or RESEND_API_KEY on the API to send for real.</div>' : ''}
  <p class="muted small">Automatic daily sending is <b>${os.sendingEnabled ? 'on' : 'off'}</b>${os.sendingEnabled ? '' : os.switchOn ? ' (the switch is on but no mail provider is set)' : ' (the founders switch it on on the server after approving the templates)'}.</p>
  <p class="muted small">Provider: ${esc(st.provider)}. Sent today ${st.sentToday} of ${st.dailyCap}. Every email carries an unsubscribe link, with no tracking pixels.</p>
  <div class="tabs" id="mtabs">${['templates', 'sequences', 'outbox', 'suppression'].map(t => `<button data-t="${t}" class="${t === mailTab ? 'on' : ''}">${esc(label(t))}</button>`).join('')}</div><div id="mbody"></div>`;
  $$('#mtabs button').forEach(b => b.onclick = () => { mailTab = b.dataset.t; mail(el); });
  const body = $('#mbody');
  await ({ templates: mailTemplates, sequences: mailSequences, outbox: mailOutbox, suppression: mailSuppression })[mailTab](body, st);
}

async function mailTemplates(el) {
  const [{ templates }, { variables }] = await Promise.all([api(G + '/mail/templates'), api(G + '/mail/variables')]);
  const show = t => {
    $('#tpl-form').innerHTML = `<h3>${t ? 'Edit template' : 'New template'}</h3>
      <label>Name<input name="name" value="${esc(t?.name)}" required></label>
      <label>Subject<input name="subject" value="${esc(t?.subject)}" required></label>
      <label>Body<textarea name="body" required>${esc(t?.body)}</textarea></label>
      <p class="muted small">Variables: ${variables.map(v => `<code>{{${esc(v)}}}</code>`).join(' ')}. An opt-out line is added to every email automatically.</p>
      <div class="actions"><button class="btn primary" type="submit">Save</button>${t ? '<button class="btn" type="button" id="prev-tpl">Preview</button>' : ''}</div><pre class="preview" id="tpl-prev" hidden></pre>`;
    $('#tpl-form').dataset.id = t?.id || '';
    if (t) $('#prev-tpl').onclick = async () => { const r = await api(`${G}/mail/templates/${t.id}/preview`, { method: 'POST', json: {} }); const p = $('#tpl-prev'); p.hidden = false; p.textContent = r.subject + '\n\n' + r.body; };
  };
  el.innerHTML = `<div class="grid2"><div><div class="table-wrap"><table><thead><tr><th>Template</th><th>Subject</th><th></th></tr></thead><tbody>${templates.map(t => `<tr><td>${esc(t.name)}</td><td class="muted">${esc(t.subject)}</td><td><button class="btn small" data-edit="${esc(t.id)}">Edit</button></td></tr>`).join('') || '<tr><td colspan="3" class="empty">No templates yet.</td></tr>'}</tbody></table></div><p><button class="btn" id="new-tpl">New template</button></p></div><form id="tpl-form" class="form card"></form></div>`;
  show(null);
  $('#new-tpl').onclick = () => show(null);
  $$('[data-edit]').forEach(b => b.onclick = () => show(templates.find(t => t.id === b.dataset.edit)));
  $('#tpl-form').addEventListener('submit', async e => {
    e.preventDefault(); const f = e.currentTarget, id = f.dataset.id, json = { name: f.name.value, subject: f.subject.value, body: f.body.value };
    try { await api(id ? `${G}/mail/templates/${id}` : G + '/mail/templates', { method: id ? 'PATCH' : 'POST', json }); toast('Saved.'); mail($('#main')); } catch (x) { toast(x.message, true); }
  });
}

async function mailSequences(el) {
  const [{ sequences }, { templates }] = await Promise.all([api(G + '/mail/sequences'), api(G + '/mail/templates')]);
  const stepRow = (d, t) => `<div class="step"><input type="number" min="0" value="${d}" aria-label="Day"><select aria-label="Template">${options(templates.map(x => [x.id, x.name]), t)}</select><button class="btn small" type="button" data-rm>Remove</button></div>`;
  el.innerHTML = `<div class="grid2"><div>${sequences.map(s => `<div class="card" style="margin-bottom:10px"><h3>${esc(s.name)} ${s.active ? '' : '<span class="pill">Paused</span>'}</h3>
      <p class="muted small">${s.steps.map(x => `Day ${x.day_offset}: ${esc(x.template_name)}`).join(' → ')}</p>
      <p class="muted small">Active ${s.enrolments.active || 0}, finished ${s.enrolments.done || 0}, stopped ${s.enrolments.stopped || 0}</p>
      <div class="row"><label>Segment<select data-seg="${esc(s.id)}">${options(Object.entries(SEGMENTS), '', 'Any')}</select></label>
      <label>City<select data-city="${esc(s.id)}">${options(['Lagos', 'Abuja', 'Port Harcourt'], '', 'Any')}</select></label>
      <button class="btn small" data-enrol="${esc(s.id)}">Enrol matching leads with email</button>
      <button class="btn small" data-toggle="${esc(s.id)}" data-active="${s.active ? 1 : 0}">${s.active ? 'Pause' : 'Resume'}</button></div></div>`).join('') || '<p class="empty">No sequences yet.</p>'}</div>
    <form id="seq-form" class="form card"><h3>New sequence</h3><label>Name<input name="name" required></label>
      <div class="steps" id="steps">${stepRow(0, templates[0]?.id)}${stepRow(3, templates[0]?.id)}${stepRow(7, templates[0]?.id)}</div>
      <div class="actions"><button class="btn" type="button" id="add-step">Add step</button><button class="btn primary" type="submit" ${templates.length ? '' : 'disabled'}>Create</button></div>
      ${templates.length ? '' : '<p class="muted small">Create a template first.</p>'}<p class="muted small">Enrolled leads who reply, opt out, bounce or say not interested are taken out automatically.</p></form></div>`;
  const rmHook = () => $$('[data-rm]', el).forEach(b => b.onclick = () => b.closest('.step').remove());
  rmHook();
  $('#add-step').onclick = () => { $('#steps').insertAdjacentHTML('beforeend', stepRow(7, templates[0]?.id)); rmHook(); };
  $('#seq-form').addEventListener('submit', async e => {
    e.preventDefault();
    const steps = $$('.step', el).map(r => ({ day: Number($('input', r).value), templateId: $('select', r).value }));
    try { await api(G + '/mail/sequences', { method: 'POST', json: { name: e.currentTarget.name.value, steps } }); toast('Sequence created.'); mail($('#main')); } catch (x) { toast(x.message, true); }
  });
  $$('[data-enrol]').forEach(b => b.onclick = async () => {
    const id = b.dataset.enrol, filter = {}, seg = $(`[data-seg="${id}"]`).value, city = $(`[data-city="${id}"]`).value;
    if (seg) filter.segment = seg; if (city) filter.city = city;
    if (!confirm('Enrol ' + (seg ? SEGMENTS[seg] : 'all segments') + (city ? ' in ' + city : '') + '? Nothing is sent until you press Send in the outbox.')) return;
    try { const r = await api(`${G}/mail/sequences/${id}/enrol`, { method: 'POST', json: { filter } }); toast(`Enrolled ${r.enrolled}, skipped ${r.skipped}.`); mail($('#main')); } catch (x) { toast(x.message, true); }
  });
  $$('[data-toggle]').forEach(b => b.onclick = async () => { try { await api(`${G}/mail/sequences/${b.dataset.toggle}`, { method: 'PATCH', json: { active: b.dataset.active !== '1' } }); mail($('#main')); } catch (x) { toast(x.message, true); } });
}

async function mailOutbox(el, st) {
  const { outbox } = await api(G + '/mail/outbox');
  el.innerHTML = `<div class="actions" style="margin-bottom:12px"><button class="btn" id="qdue">Queue due sequence steps</button><button class="btn primary" id="send">Send queued mail</button></div>
  <div class="table-wrap"><table><thead><tr><th>To</th><th>Subject</th><th>Status</th><th>When</th><th></th></tr></thead><tbody>${outbox.map(o => `<tr><td>${esc(o.to_email)}<br><span class="muted small">${esc(o.company || o.lead_name || '')}</span></td><td>${esc(o.subject)}${o.error ? `<br><span class="muted small">${esc(o.error)}</span>` : ''}</td><td>${statusPill(o.status)}</td><td class="muted">${esc(fmtDateTime(o.sent_at || o.scheduled_at))}</td><td>${o.status === 'queued' ? `<button class="btn small" data-cancel="${esc(o.id)}">Cancel</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">The outbox is empty.</td></tr>'}</tbody></table></div>`;
  $('#qdue').onclick = async () => { try { const r = await api(G + '/mail/queue-due', { method: 'POST', json: {} }); toast(`Queued ${r.queued}.`); mail($('#main')); } catch (x) { toast(x.message, true); } };
  $('#send').onclick = async () => {
    if (!confirm(st.provider === 'log' ? 'No provider is set: this only logs to the server and delivers nothing. Continue?' : `Send queued mail now through ${st.provider}? Up to ${st.dailyCap - st.sentToday} more can go today.`)) return;
    try { const r = await api(G + '/mail/send', { method: 'POST', json: {} }); toast(`Queued ${r.queued}, sent ${r.sent}, failed ${r.failed}, skipped ${r.skipped}${r.capped ? '. Daily cap reached.' : '.'}`); mail($('#main')); } catch (x) { toast(x.message, true); }
  };
  $$('[data-cancel]').forEach(b => b.onclick = async () => { try { await api(`${G}/mail/outbox/${b.dataset.cancel}/cancel`, { method: 'POST', json: {} }); mail($('#main')); } catch (x) { toast(x.message, true); } });
}

async function mailSuppression(el) {
  const { suppressions } = await api(G + '/mail/suppressions');
  el.innerHTML = `<p class="muted">These addresses are never emailed again. Opt-outs from the unsubscribe link land here, and so do bounces.</p>
  <form id="sup-form" class="row" style="margin-bottom:12px"><label>Email<input name="email" type="email" required></label><label>Reason<select name="reason">${options([['manual', 'Asked us to stop'], ['bounced', 'Bounced'], ['unsubscribed', 'Unsubscribed']], 'manual')}</select></label><button class="btn primary" type="submit">Add</button></form>
  <div class="table-wrap"><table><thead><tr><th>Email</th><th>Reason</th><th>Added</th></tr></thead><tbody>${suppressions.map(s => `<tr><td>${esc(s.email)}</td><td>${esc(label(s.reason))}</td><td class="muted">${esc(fmtDate(s.at))}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">No one has opted out yet.</td></tr>'}</tbody></table></div>`;
  $('#sup-form').addEventListener('submit', async e => { e.preventDefault(); const f = e.currentTarget; try { await api(G + '/mail/suppressions', { method: 'POST', json: { email: f.email.value, reason: f.reason.value } }); mail($('#main')); } catch (x) { toast(x.message, true); } });
}

/* ---------------- waitlist ---------------- */
async function waitlist(el) {
  const w = await api(G + '/waitlist');
  el.innerHTML = head('Waitlist', 'Who signed up, and where they came from.', `<button class="btn primary" id="pull">Pull from landing site</button><button class="btn" id="exp-w">Export</button>`) + `
  <div class="grid2"><div class="card chart"><h2>By source</h2>${chart.hbars(SOURCES.map(s => ({ label: label(s), value: (w.bySource.find(r => r.source === s) || {}).n || 0, color: s === 'cold_email' ? '#FFB86B' : '#0A0C0F' })))}</div>
  <form id="wl-form" class="form card"><h3>Add someone from a call</h3><div class="row"><label>Email<input name="email" type="email" required></label><label>First name<input name="first"></label></div><div class="row"><label>Source<select name="source">${options(SOURCES, 'call')}</select></label></div><button class="btn" type="submit">Add</button></form></div>
  <div class="table-wrap"><table><thead><tr><th>Email</th><th>Name</th><th>Source</th><th>From lead</th><th>Signed up</th></tr></thead><tbody>${w.signups.map(s => `<tr><td>${esc(s.email)}</td><td>${esc(s.first_name || '')}</td><td>${esc(label(s.source))}</td><td>${esc(s.lead_company || s.lead_name || '')}</td><td class="muted">${esc(fmtDate(s.signed_up_at))}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No sign-ups imported yet.</td></tr>'}</tbody></table></div>`;
  $('#exp-w').onclick = () => download(G + '/export/waitlist.csv', 'waitlist.csv');
  $('#pull').onclick = async e => { e.target.disabled = true; try { const r = await api(G + '/waitlist/import', { method: 'POST', json: {} }); toast(`Read ${r.rows} sign-ups, ${r.added} new.`); waitlist(el); } catch (x) { toast(x.message, true); e.target.disabled = false; } };
  $('#wl-form').addEventListener('submit', async e => { e.preventDefault(); const f = e.currentTarget; try { await api(G + '/waitlist', { method: 'POST', json: { email: f.email.value, first: f.first.value || undefined, source: f.source.value } }); waitlist(el); } catch (x) { toast(x.message, true); } });
}

/* ---------------- revenue ---------------- */
async function revenue(el) {
  const [r, m] = await Promise.all([api(G + '/revenue'), api(G + '/metrics')]);
  const today = new Date().toISOString().slice(0, 10);
  el.innerHTML = head('Revenue', 'Entered by hand for now. Amounts are naira.', `<button class="btn" id="exp-r">Export</button>`) + `
  <div class="cards"><div class="card stat accent"><b>${naira(m.revenue.totalKobo)}</b><span>Total recorded</span></div><div class="card stat"><b>${r.entries.length}</b><span>Payments</span></div></div>
  <div class="grid2"><div class="card chart"><h2>By month</h2>${chart.bars(m.revenue.byMonth.map(x => ({ label: x.month, value: Math.round(x.kobo / 100) })), { fmt: v => '₦' + v.toLocaleString('en-NG'), color: '#FFB86B' })}</div>
  <div class="card chart"><h2>By offer</h2>${chart.hbars(m.revenue.byOffer.map(x => ({ label: x.label, value: Math.round(x.kobo / 100) })), { fmt: v => '₦' + v.toLocaleString('en-NG') })}</div></div>
  <form id="rev-form" class="form card" style="max-width:none;margin-bottom:14px"><h3>Add a payment</h3>
    <div class="row"><label>Customer<input name="customer" required></label><label>Amount in naira<input name="amount" type="number" min="1" step="0.01" required></label><label>Date<input name="date" type="date" value="${today}" required></label></div>
    <div class="row"><label>Offer<select name="offer">${options(Object.entries(OFFERS), 'connect')}</select></label><label>Kind<select name="kind">${options(Object.entries(KINDS), 'setup_fee')}</select></label><label>Lead code <span class="muted">(optional)</span><input name="code" placeholder="From the lead drawer"></label></div>
    <label>Note<input name="note"></label><p id="rev-err" class="err"></p><button class="btn primary" type="submit">Save payment</button></form>
  <div class="table-wrap"><table><thead><tr><th>Date</th><th>Customer</th><th>Offer</th><th>Kind</th><th class="num">Amount</th><th></th></tr></thead><tbody>${r.entries.map(x => `<tr><td>${esc(x.on_date)}</td><td>${esc(x.customer)}${x.note ? `<br><span class="muted small">${esc(x.note)}</span>` : ''}</td><td>${esc(OFFERS[x.offer] || x.offer)}</td><td>${esc(KINDS[x.kind] || x.kind)}</td><td class="num">${naira(x.amount_kobo)}</td><td><button class="btn small danger" data-del="${esc(x.id)}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No payments recorded yet.</td></tr>'}</tbody></table></div>`;
  $('#exp-r').onclick = () => download(G + '/export/revenue.csv', 'revenue.csv');
  $$('[data-del]').forEach(b => b.onclick = async () => { if (!confirm('Delete this payment?')) return; try { await api(`${G}/revenue/${b.dataset.del}`, { method: 'DELETE' }); revenue(el); } catch (x) { toast(x.message, true); } });
  $('#rev-form').addEventListener('submit', async e => {
    e.preventDefault(); const f = e.currentTarget, err = $('#rev-err'); err.textContent = '';
    try {
      let leadId = null;
      if (f.code.value.trim()) {
        const found = await api(`${G}/leads?q=${encodeURIComponent(f.code.value.trim())}&limit=5`);
        leadId = found.leads.find(l => l.code === f.code.value.trim())?.id;
        if (!leadId) throw new Error('No lead has that code.');
      }
      await api(G + '/revenue', { method: 'POST', json: { customer: f.customer.value.trim(), amountKobo: Math.round(Number(f.amount.value) * 100), date: f.date.value, offer: f.offer.value, kind: f.kind.value, leadId, note: f.note.value.trim() || undefined } });
      toast('Saved.'); revenue(el);
    } catch (x) { err.textContent = x.message; }
  });
}

if (token) boot(); else showLogin();
})();
