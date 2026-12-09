import type { Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import { audit, badRequest, body, env, notFound, now, randomId, safeEqual, tx, type AppEnv, type DB, type authMiddleware } from "@platform/core";
import { parseCsv, toCsv } from "./csv.js";
import { dailyCap, isSuppressed, providerFromEnv, queueDue, queueEmail, renderTemplate, runMailCycle, sendingEnabled, sentToday, suppress, readUnsubscribeToken, VARIABLES, type MailProvider } from "./mail.js";
import { applyTouch } from "./touch.js";
import { runDailyOutreach } from "./outreach.js";
import { importWaitlistCsv, pullWaitlist, recordSignup, SOURCES } from "./waitlist.js";

type Auth = ReturnType<typeof authMiddleware>;

export const SEGMENTS = ["hosts", "developers", "partners"] as const;
export const STATUSES = ["new", "contacted", "replied", "interested", "waitlisted", "customer", "not_interested", "unsubscribed", "bounced"] as const;
export const CHANNELS = ["email", "call", "whatsapp"] as const;
export const OUTCOMES = ["sent", "no_answer", "replied", "interested", "not_interested", "bounced", "unsubscribed"] as const;
export const OFFERS = ["connect", "starter_kit", "properties"] as const;
export const OFFER_LABELS: Record<string, string> = { connect: "Rudi Connect", starter_kit: "Rudi Starter Kit", properties: "Rudi for Properties" };
export const COUNTRIES = ["Nigeria", "Ghana", "Rwanda", "South Africa"] as const;
const DIAL: Record<string, { cc: string; len: number; first: RegExp }> = {
  Nigeria: { cc: "234", len: 10, first: /^[1-9]/ }, Ghana: { cc: "233", len: 9, first: /^[2-5]/ },
  Rwanda: { cc: "250", len: 9, first: /^[2789]/ }, "South Africa": { cc: "27", len: 9, first: /^[1-8]/ },
};
export const KINDS = ["setup_fee", "monthly", "hardware"] as const;

const ROLE_INBOX = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse|webmaster|bounce[s]?|root|hostmaster|privacy|legal|billing|noc|security|newsletter|unsubscribe)$/i;
const EMAIL_RE = /^[^\s@,;<>"]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export const cleanEmail = (v: string | null | undefined): string | null => {
  const e = (v ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 254) return null;
  return ROLE_INBOX.test(e.split("@")[0]!) ? null : e;
};

/** Phones to +E.164 for the lead's country (local 0-prefixed numbers get the country code). Null when it doesn't look like a phone. */
export function cleanPhone(v: string | null | undefined, country = "Nigeria"): string | null {
  const c = DIAL[country] ?? DIAL.Nigeria!;
  let d = (v ?? "").replace(/[^\d+]/g, "");
  if (!d) return null;
  if (d.startsWith("+")) d = d.slice(1);
  else if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0")) d = c.cc + d.slice(1);
  else if (country === "Nigeria" && d.length === 10 && /^[789]/.test(d)) d = c.cc + d;
  if (d.startsWith(c.cc + "0")) d = c.cc + d.slice(c.cc.length + 1);
  if (!d.startsWith(c.cc)) return d.length >= 10 && d.length <= 15 ? "+" + d : null; // another country's number: keep as given
  const rest = d.slice(c.cc.length);
  return rest.length === c.len && c.first.test(rest) ? "+" + d : null;
}

const segmentOf = (s: string) => {
  const x = s.trim().toLowerCase();
  if (/^host|short|airbnb|propert.*manag/.test(x)) return "hosts";
  if (/^dev|engineer|software/.test(x)) return "developers";
  if (/^partner|install|electric|facility|real|estate|reseller/.test(x)) return "partners";
  return (SEGMENTS as readonly string[]).includes(x) ? x : null;
};

const newCode = () => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  let s = "";
  for (let i = 0; i < 7; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
};

type Lead = {
  id: string; code: string; segment: string; name: string | null; company: string | null; role: string | null; email: string | null; phone: string | null;
  city: string | null; source_url: string | null; found_at: string | null; notes: string | null; status: string; assigned_to: string | null; created_at: number; updated_at: number;
};

const LEAD_COLS = ["id", "code", "country", "found_on", "segment", "name", "company", "role", "email", "phone", "city", "source_url", "found_at", "notes", "status", "assigned_to", "created_at", "updated_at"];

const lagosDay = (t: number) => new Date(t + 3600_000).toISOString().slice(0, 10);

export function importLeads(db: DB, rows: Record<string, string>[], actor: string | null, runDate: string = lagosDay(now())) {
  const res = { rows: rows.length, added: 0, duplicates: 0, invalid: 0, suppressed: 0, roleInboxes: 0 };
  const t = now();
  tx(db, () => {
    for (const r of rows) {
      const segment = segmentOf(r.segment ?? "");
      const rawEmail = (r.email ?? "").trim();
      const email = cleanEmail(rawEmail);
      if (rawEmail && !email && EMAIL_RE.test(rawEmail.toLowerCase())) res.roleInboxes++;
      const country = COUNTRIES.find((x) => x.toLowerCase() === (r.country ?? "").trim().toLowerCase()) ?? "Nigeria";
      const phone = cleanPhone(r.phone, country);
      if (!segment || (!email && !phone) || !(r.name || r.company)) { res.invalid++; continue; }
      if (email && isSuppressed(db, email)) { res.suppressed++; continue; }
      if ((email && db.prepare("select 1 from growth_leads where email = ?").get(email)) || (phone && db.prepare("select 1 from growth_leads where phone = ?").get(phone))) { res.duplicates++; continue; }
      let code = newCode();
      while (db.prepare("select 1 from growth_leads where code = ?").get(code)) code = newCode();
      db.prepare(
        `insert into growth_leads (id, code, country, segment, name, company, role, email, phone, city, source_url, found_at, notes, status, found_on, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?)`,
      ).run(randomId("led"), code, country, segment, r.name || null, r.company || null, r.role || null, email, phone, r.city || null, r.source_url || null, r.found_at || null, r.notes || null, runDate, t, t);
      res.added++;
    }
    audit(db, actor, "growth.leads.import", null, res);
  });
  return res;
}

const startOfLagosDay = (t: number) => Math.floor((t + 3600_000) / 86_400_000) * 86_400_000 - 3600_000;

export function growthRoutes(app: Hono<AppEnv>, db: DB, auth: Auth, opts: { provider?: () => MailProvider; fetchImpl?: typeof fetch } = {}) {
  const admin = auth.role("admin");
  const provider = () => opts.provider?.() ?? providerFromEnv();
  const P = "/admin/growth";
  const actor = (c: any) => (c.get("user") as { id: string } | undefined)?.id ?? null;

  // ------------------------------------------------------------------ public: unsubscribe

  const doUnsub = (c: any, t: string | undefined) => {
    const email = t ? readUnsubscribeToken(t) : null;
    if (!email) return null;
    suppress(db, email, "unsubscribed", "link");
    audit(db, null, "growth.unsubscribe", email);
    return email;
  };
  const page = (msg: string, code = 200) =>
    new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rudi</title><body style="font-family:Arial,sans-serif;background:#F5F7F2;color:#0A0C0F;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:420px;padding:24px"><h1 style="font-size:22px">${msg}</h1><p style="color:#66707A">You can close this page.</p></main>`,
      { status: code, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  app.get("/growth/unsubscribe", (c) => (doUnsub(c, c.req.query("t")) ? page("You are unsubscribed. We will not email you again.") : page("This link is not valid.", 400)));
  // RFC 8058 one-click: mail clients POST here
  app.post("/growth/unsubscribe", (c) => (doUnsub(c, c.req.query("t")) ? page("You are unsubscribed.") : page("This link is not valid.", 400)));

  // ------------------------------------------------------------------ team

  app.get(`${P}/team`, admin, (c) => c.json({ team: db.prepare("select id, name, email from users where role = 'admin' and status = 'active' order by name").all() }));

  // ------------------------------------------------------------------ leads

  /** Admin session, or the lead finder job's service token (env GROWTH_IMPORT_TOKEN). The token can only import leads. */
  const adminOrImportToken: MiddlewareHandler<AppEnv> = async (c, next) => {
    const want = env("GROWTH_IMPORT_TOKEN");
    const got = c.req.header("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (want && want.length >= 16 && got && safeEqual(got, want)) { c.set("importJob" as never, true as never); return next(); }
    return admin(c, next);
  };
  app.post(`${P}/leads/import`, adminOrImportToken, async (c) => {
    const job = c.get("importJob" as never) as boolean | undefined;
    const ct = c.req.header("content-type") ?? "";
    let csv: string | undefined, runDate = c.req.header("x-run-date") || undefined, rows: Record<string, string>[] | undefined;
    if (ct.includes("json")) {
      const j = (await c.req.json().catch(() => ({}))) as { csv?: string; leads?: Record<string, string>[]; runDate?: string };
      csv = j.csv; rows = j.leads; runDate = j.runDate ?? runDate;
    } else csv = await c.req.text();
    if (runDate && !/^\d{4}-\d{2}-\d{2}$/.test(runDate)) throw badRequest("runDate must be YYYY-MM-DD.");
    if (!rows && (!csv || typeof csv !== "string")) throw badRequest("Send the CSV as text/csv or JSON { csv } or { leads: [...] }.");
    const res = importLeads(db, rows ?? parseCsv(csv!), job ? null : actor(c), runDate);
    if (job) audit(db, "import-job", "growth.leads.import", null, res);
    return c.json(res);
  });

  const leadWhere = (q: Record<string, string | undefined>) => {
    const w: string[] = [], a: unknown[] = [];
    if (q.segment) { w.push("l.segment = ?"); a.push(q.segment); }
    if (q.country) { w.push("l.country = ?"); a.push(q.country); }
    if (q.status) { w.push("l.status = ?"); a.push(q.status); }
    if (q.city) { w.push("l.city like ?"); a.push(q.city); }
    if (q.assigned === "none") w.push("l.assigned_to is null");
    else if (q.assigned) { w.push("l.assigned_to = ?"); a.push(q.assigned); }
    if (q.has === "email") w.push("l.email is not null");
    if (q.has === "phone") w.push("l.phone is not null");
    if (q.q) { w.push("(l.name like ? or l.company like ? or l.email like ? or l.phone like ? or l.code = ?)"); const s = `%${q.q}%`; a.push(s, s, s, s, q.q); }
    if (q.untouched === "1") w.push("not exists (select 1 from growth_touches t where t.lead_id = l.id)");
    if (q.due === "1") { w.push("l.id in (select lead_id from growth_touches where next_follow_up is not null and next_follow_up <= ? and at = (select max(at) from growth_touches x where x.lead_id = growth_touches.lead_id))"); a.push(now()); }
    return { sql: w.length ? "where " + w.join(" and ") : "", a };
  };

  app.get(`${P}/leads`, admin, (c) => {
    const q = c.req.query();
    const { sql, a } = leadWhere(q);
    const limit = Math.min(Number(q.limit) || 100, 500), offset = Math.max(Number(q.offset) || 0, 0);
    const total = (db.prepare(`select count(*) n from growth_leads l ${sql}`).get(...a) as { n: number }).n;
    const leads = db.prepare(
      `select l.*, u.name assigned_name,
              (select max(at) from growth_touches t where t.lead_id = l.id) last_touch_at,
              (select count(*) from growth_touches t where t.lead_id = l.id) touch_count,
              (select next_follow_up from growth_touches t where t.lead_id = l.id order by at desc limit 1) next_follow_up
         from growth_leads l left join users u on u.id = l.assigned_to ${sql}
        order by l.created_at desc, l.rowid desc limit ? offset ?`,
    ).all(...a, limit, offset);
    return c.json({ total, leads });
  });

  app.get(`${P}/leads/:id`, admin, (c) => {
    const lead = db.prepare("select * from growth_leads where id = ?").get(c.req.param("id")) as Lead | undefined;
    if (!lead) throw notFound("No such lead.");
    const touches = db.prepare("select t.*, u.name by_name from growth_touches t left join users u on u.id = t.by_user where lead_id = ? order by at desc").all(lead.id);
    const waitlist = lead.email ? db.prepare("select * from growth_waitlist where lead_id = ? or email = ?").all(lead.id, lead.email) : db.prepare("select * from growth_waitlist where lead_id = ?").all(lead.id);
    return c.json({ lead, touches, waitlist, suppressed: lead.email ? isSuppressed(db, lead.email) : false });
  });

  app.patch(`${P}/leads/:id`, admin, async (c) => {
    const id = c.req.param("id");
    const input = await body(c, z.object({
      status: z.enum(STATUSES).optional(), notes: z.string().max(2000).nullable().optional(), role: z.string().max(120).nullable().optional(),
      name: z.string().max(160).nullable().optional(), company: z.string().max(160).nullable().optional(),
    }));
    if (!db.prepare("select 1 from growth_leads where id = ?").get(id)) throw notFound("No such lead.");
    for (const [k, v] of Object.entries(input)) if (v !== undefined) db.prepare(`update growth_leads set ${k} = ?, updated_at = ? where id = ?`).run(v, now(), id);
    audit(db, actor(c), "growth.lead.update", id, input);
    return c.json({ lead: db.prepare("select * from growth_leads where id = ?").get(id) });
  });

  const assign = (leadIds: string[], userId: string | null) => {
    if (userId && !db.prepare("select 1 from users where id = ? and role = 'admin'").get(userId)) throw badRequest("Assign to one of the founders.");
    for (const id of leadIds) db.prepare("update growth_leads set assigned_to = ?, updated_at = ? where id = ?").run(userId, now(), id);
  };
  app.post(`${P}/leads/:id/assign`, admin, async (c) => {
    const input = await body(c, z.object({ userId: z.string().nullable() }));
    if (!db.prepare("select 1 from growth_leads where id = ?").get(c.req.param("id"))) throw notFound("No such lead.");
    assign([c.req.param("id")], input.userId);
    return c.json({ ok: true });
  });
  app.post(`${P}/leads/assign`, admin, async (c) => {
    const input = await body(c, z.object({ ids: z.array(z.string()).min(1).max(1000), userId: z.string().nullable() }));
    tx(db, () => assign(input.ids, input.userId));
    return c.json({ ok: true, count: input.ids.length });
  });
  /** Split unassigned leads evenly between the founders, in the order they were added. */
  app.post(`${P}/leads/auto-assign`, admin, async (c) => {
    const team = db.prepare("select id from users where role = 'admin' and status = 'active' order by created_at").all() as { id: string }[];
    if (!team.length) throw badRequest("No founders to assign to.");
    const ids = db.prepare("select id from growth_leads where assigned_to is null order by created_at, rowid").all() as { id: string }[];
    tx(db, () => ids.forEach((r, i) => assign([r.id], team[i % team.length]!.id)));
    return c.json({ ok: true, count: ids.length });
  });

  // ------------------------------------------------------------------ touches

  app.post(`${P}/leads/:id/touches`, admin, async (c) => {
    const id = c.req.param("id");
    const input = await body(c, z.object({
      channel: z.enum(CHANNELS), outcome: z.enum(OUTCOMES), note: z.string().max(2000).optional(),
      nextFollowUp: z.number().int().positive().nullable().optional(), at: z.number().int().positive().optional(),
    }));
    const lead = db.prepare("select * from growth_leads where id = ?").get(id) as Lead | undefined;
    if (!lead) throw notFound("No such lead.");
    const tid = applyTouch(db, lead, { channel: input.channel, outcome: input.outcome, note: input.note, nextFollowUp: input.nextFollowUp ?? null, at: input.at }, actor(c));
    return c.json({ id: tid, lead: db.prepare("select * from growth_leads where id = ?").get(id) }, 201);
  });

  // ------------------------------------------------------------------ exports

  const csvRes = (name: string, text: string) =>
    new Response(text, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" } });

  app.get(`${P}/export/leads.csv`, admin, (c) => {
    const { sql, a } = leadWhere(c.req.query());
    const rows = db.prepare(`select l.*, u.name assigned_name from growth_leads l left join users u on u.id = l.assigned_to ${sql} order by l.created_at, l.rowid`).all(...a) as Record<string, unknown>[];
    return csvRes("leads.csv", toCsv([...LEAD_COLS, "assigned_name"], rows));
  });
  app.get(`${P}/export/touches.csv`, admin, (c) => {
    const rows = db.prepare(
      `select t.at, t.channel, t.outcome, t.note, t.next_follow_up, u.name by_name, l.name lead_name, l.company, l.email, l.phone, l.segment
         from growth_touches t join growth_leads l on l.id = t.lead_id left join users u on u.id = t.by_user order by t.at`,
    ).all() as Record<string, unknown>[];
    return csvRes("touches.csv", toCsv(["at", "channel", "outcome", "note", "next_follow_up", "by_name", "lead_name", "company", "email", "phone", "segment"], rows));
  });
  app.get(`${P}/export/waitlist.csv`, admin, (c) => {
    const rows = db.prepare("select w.email, w.first_name, w.seg, w.source, w.ref, w.signed_up_at, l.company lead_company from growth_waitlist w left join growth_leads l on l.id = w.lead_id order by w.signed_up_at").all() as Record<string, unknown>[];
    return csvRes("waitlist.csv", toCsv(["email", "first_name", "seg", "source", "ref", "signed_up_at", "lead_company"], rows));
  });
  app.get(`${P}/export/revenue.csv`, admin, (c) => {
    const rows = db.prepare("select on_date, customer, offer, kind, amount_kobo, note from growth_revenue order by on_date").all() as Record<string, unknown>[];
    return csvRes("revenue.csv", toCsv(["on_date", "customer", "offer", "kind", "amount_kobo", "note"], rows));
  });

  // ------------------------------------------------------------------ mail: templates, sequences

  const tplIn = z.object({ name: z.string().trim().min(1).max(120), subject: z.string().trim().min(1).max(200), body: z.string().min(1).max(8000) });
  app.get(`${P}/mail/variables`, admin, (c) => c.json({ variables: VARIABLES }));
  app.get(`${P}/mail/templates`, admin, (c) => c.json({ templates: db.prepare("select * from growth_templates order by created_at").all() }));
  app.post(`${P}/mail/templates`, admin, async (c) => {
    const i = await body(c, tplIn);
    const id = randomId("tpl"), t = now();
    db.prepare("insert into growth_templates (id, name, subject, body, created_at, updated_at) values (?, ?, ?, ?, ?, ?)").run(id, i.name, i.subject, i.body, t, t);
    return c.json({ template: db.prepare("select * from growth_templates where id = ?").get(id) }, 201);
  });
  app.patch(`${P}/mail/templates/:id`, admin, async (c) => {
    const i = await body(c, tplIn.partial());
    const id = c.req.param("id");
    if (!db.prepare("select 1 from growth_templates where id = ?").get(id)) throw notFound("No such template.");
    for (const [k, v] of Object.entries(i)) if (v !== undefined) db.prepare(`update growth_templates set ${k} = ?, updated_at = ? where id = ?`).run(v, now(), id);
    return c.json({ template: db.prepare("select * from growth_templates where id = ?").get(id) });
  });
  app.delete(`${P}/mail/templates/:id`, admin, (c) => {
    const id = c.req.param("id");
    if (db.prepare("select 1 from growth_sequence_steps where template_id = ?").get(id)) throw badRequest("A sequence still uses this template.");
    db.prepare("delete from growth_templates where id = ?").run(id);
    return c.json({ ok: true });
  });
  app.post(`${P}/mail/templates/:id/preview`, admin, async (c) => {
    const i = await body(c, z.object({ leadId: z.string().optional() }));
    const tpl = db.prepare("select * from growth_templates where id = ?").get(c.req.param("id")) as { subject: string; body: string } | undefined;
    if (!tpl) throw notFound("No such template.");
    const lead = (i.leadId ? db.prepare("select * from growth_leads where id = ?").get(i.leadId) : undefined) as Lead | undefined
      ?? { name: "Ada Okafor", company: "Lekki Stays", role: "Founder", city: "Lagos", code: "preview", email: "ada@example.com" };
    return c.json({ subject: renderTemplate(tpl.subject, lead), body: renderTemplate(tpl.body, lead) });
  });

  const seqRow = (id: string) => {
    const s = db.prepare("select * from growth_sequences where id = ?").get(id) as { id: string } | undefined;
    if (!s) return undefined;
    const steps = db.prepare("select s.step_no, s.day_offset, s.template_id, t.name template_name from growth_sequence_steps s join growth_templates t on t.id = s.template_id where sequence_id = ? order by step_no").all(id);
    const e = db.prepare("select status, count(*) n from growth_enrolments where sequence_id = ? group by status").all(id) as { status: string; n: number }[];
    return { ...s, steps, enrolments: Object.fromEntries(e.map((r) => [r.status, r.n])) };
  };
  const autoIn = z.string().regex(/^(\*|(hosts|developers|partners)(,(hosts|developers|partners))*)$/).nullable();
const stepsIn = z.array(z.object({ day: z.number().int().min(0).max(120), templateId: z.string() })).min(1).max(10);
  const writeSteps = (id: string, steps: z.infer<typeof stepsIn>) => {
    db.prepare("delete from growth_sequence_steps where sequence_id = ?").run(id);
    steps.slice().sort((a, b) => a.day - b.day).forEach((s, i) => {
      if (!db.prepare("select 1 from growth_templates where id = ?").get(s.templateId)) throw badRequest("Unknown template in steps.");
      db.prepare("insert into growth_sequence_steps (sequence_id, step_no, day_offset, template_id) values (?, ?, ?, ?)").run(id, i + 1, s.day, s.templateId);
    });
  };
  app.get(`${P}/mail/sequences`, admin, (c) => c.json({ sequences: (db.prepare("select id from growth_sequences order by created_at").all() as { id: string }[]).map((r) => seqRow(r.id)) }));
  app.post(`${P}/mail/sequences`, admin, async (c) => {
    const i = await body(c, z.object({ name: z.string().trim().min(1).max(120), steps: stepsIn, autoSegments: autoIn.optional() }));
    const id = randomId("seq");
    tx(db, () => { db.prepare("insert into growth_sequences (id, name, created_at, auto_segments) values (?, ?, ?, ?)").run(id, i.name, now(), i.autoSegments ?? null); writeSteps(id, i.steps); });
    return c.json({ sequence: seqRow(id) }, 201);
  });
  app.patch(`${P}/mail/sequences/:id`, admin, async (c) => {
    const id = c.req.param("id");
    const i = await body(c, z.object({ name: z.string().trim().min(1).max(120).optional(), active: z.boolean().optional(), steps: stepsIn.optional(), autoSegments: autoIn.optional() }));
    if (!seqRow(id)) throw notFound("No such sequence.");
    tx(db, () => {
      if (i.name) db.prepare("update growth_sequences set name = ? where id = ?").run(i.name, id);
      if (i.active !== undefined) db.prepare("update growth_sequences set active = ? where id = ?").run(i.active ? 1 : 0, id);
      if (i.autoSegments !== undefined) db.prepare("update growth_sequences set auto_segments = ? where id = ?").run(i.autoSegments, id);
      if (i.steps) writeSteps(id, i.steps);
    });
    return c.json({ sequence: seqRow(id) });
  });
  app.post(`${P}/mail/sequences/:id/enrol`, admin, async (c) => {
    const id = c.req.param("id");
    const i = await body(c, z.object({ leadIds: z.array(z.string()).max(1000).optional(), filter: z.record(z.string()).optional() }).refine((v) => v.leadIds || v.filter, "Give leadIds or a filter."));
    if (!seqRow(id)) throw notFound("No such sequence.");
    const leads = i.leadIds
      ? (i.leadIds.map((x) => db.prepare("select * from growth_leads where id = ?").get(x)).filter(Boolean) as Lead[])
      : (() => { const { sql, a } = leadWhere({ ...i.filter, has: "email" }); return db.prepare(`select l.* from growth_leads l ${sql}`).all(...a) as Lead[]; })();
    const res = { enrolled: 0, skipped: 0 };
    tx(db, () => {
      for (const l of leads) {
        const ok = l.email && !isSuppressed(db, l.email) && !["unsubscribed", "bounced", "not_interested", "customer", "waitlisted"].includes(l.status);
        if (!ok) { res.skipped++; continue; }
        const r = db.prepare("insert into growth_enrolments (id, sequence_id, lead_id, started_at) values (?, ?, ?, ?) on conflict do nothing").run(randomId("enr"), id, l.id, now());
        if (r.changes) res.enrolled++; else res.skipped++;
      }
    });
    return c.json(res);
  });

  // ------------------------------------------------------------------ mail: outbox, sending, suppression

  app.get(`${P}/mail/status`, admin, (c) => {
    const p = provider();
    const counts = db.prepare("select status, count(*) n from growth_outbox group by status").all() as { status: string; n: number }[];
    return c.json({ provider: p.name, dailyCap: dailyCap(), sentToday: sentToday(db), counts: Object.fromEntries(counts.map((r) => [r.status, r.n])) });
  });
  app.get(`${P}/mail/outbox`, admin, (c) => {
    const st = c.req.query("status");
    const rows = db.prepare(
      `select o.id, o.lead_id, o.to_email, o.subject, o.body, o.status, o.provider, o.error, o.scheduled_at, o.sent_at, o.step_no, l.name lead_name, l.company
         from growth_outbox o left join growth_leads l on l.id = o.lead_id ${st ? "where o.status = ?" : ""} order by o.created_at desc, o.rowid desc limit 300`,
    ).all(...(st ? [st] : []));
    return c.json({ outbox: rows });
  });
  /** One-off email to chosen leads from a template (not a sequence). */
  app.post(`${P}/mail/queue`, admin, async (c) => {
    const i = await body(c, z.object({ templateId: z.string(), leadIds: z.array(z.string()).min(1).max(500) }));
    const tpl = db.prepare("select * from growth_templates where id = ?").get(i.templateId) as { id: string; subject: string; body: string } | undefined;
    if (!tpl) throw notFound("No such template.");
    let queued = 0, skipped = 0;
    tx(db, () => {
      for (const lid of i.leadIds) {
        const l = db.prepare("select * from growth_leads where id = ?").get(lid) as Lead | undefined;
        if (l && queueEmail(db, l, tpl)) queued++; else skipped++;
      }
    });
    return c.json({ queued, skipped });
  });
  app.post(`${P}/mail/outbox/:id/cancel`, admin, (c) => {
    const r = db.prepare("update growth_outbox set status = 'cancelled' where id = ? and status = 'queued'").run(c.req.param("id"));
    if (!r.changes) throw badRequest("Only queued mail can be cancelled.");
    return c.json({ ok: true });
  });
  app.post(`${P}/mail/queue-due`, admin, (c) => c.json({ queued: queueDue(db) }));
  /** Sends what is queued, up to today's cap, through the configured provider. Founders trigger this on purpose; nothing sends on its own. */
  app.post(`${P}/mail/send`, admin, async (c) => {
    const res = await runMailCycle(db, provider());
    audit(db, actor(c), "growth.mail.send", null, res);
    return c.json(res);
  });
  app.get(`${P}/mail/suppressions`, admin, (c) => c.json({ suppressions: db.prepare("select * from growth_suppressions order by at desc").all() }));
  app.post(`${P}/mail/suppressions`, admin, async (c) => {
    const i = await body(c, z.object({ email: z.string().trim().toLowerCase().email(), reason: z.enum(["unsubscribed", "bounced", "manual"]).default("manual") }));
    suppress(db, i.email, i.reason, "admin");
    audit(db, actor(c), "growth.suppress", i.email);
    return c.json({ ok: true }, 201);
  });

  app.get(`${P}/outreach/status`, admin, (c) => c.json({
    sendingEnabled: sendingEnabled(), switchOn: env("GROWTH_SENDING_ENABLED") === "true", providerSet: !!(env("SMTP_URL") || env("SMTP_HOST") || env("RESEND_API_KEY")),
    dailyCap: dailyCap(), sentToday: sentToday(db),
  }));
  /** Runs today's outreach now. Still does nothing unless sending is switched on. */
  app.post(`${P}/outreach/run`, admin, async (c) => {
    const r = await runDailyOutreach(db);
    audit(db, actor(c), "growth.outreach.run", null, r);
    return c.json(r);
  });

  // ------------------------------------------------------------------ waitlist

  app.get(`${P}/waitlist`, admin, (c) => {
    const source = c.req.query("source");
    const rows = db.prepare(
      `select w.*, l.name lead_name, l.company lead_company, l.segment lead_segment from growth_waitlist w left join growth_leads l on l.id = w.lead_id
        ${source ? "where w.source = ?" : ""} order by w.signed_up_at desc limit 1000`,
    ).all(...(source ? [source] : []));
    const bySource = db.prepare("select source, count(*) n from growth_waitlist group by source").all();
    return c.json({ signups: rows, bySource });
  });
  app.post(`${P}/waitlist`, admin, async (c) => {
    const i = await body(c, z.object({ email: z.string().trim().email(), first: z.string().max(160).optional(), seg: z.string().max(40).optional(), source: z.enum(SOURCES).default("call"), ref: z.string().max(40).optional() }));
    return c.json({ added: recordSignup(db, i) }, 201);
  });
  app.post(`${P}/waitlist/import`, admin, async (c) => {
    const ct = c.req.header("content-type") ?? "";
    try {
      const res = ct.includes("csv") || ct.includes("text/plain") ? importWaitlistCsv(db, await c.req.text()) : await pullWaitlist(db, opts.fetchImpl);
      audit(db, actor(c), "growth.waitlist.import", null, res);
      return c.json(res);
    } catch (e) {
      throw badRequest(String((e as Error).message));
    }
  });

  // ------------------------------------------------------------------ revenue

  app.get(`${P}/revenue`, admin, (c) => c.json({ entries: db.prepare("select * from growth_revenue order by on_date desc, created_at desc limit 1000").all(), offers: OFFER_LABELS }));
  app.post(`${P}/revenue`, admin, async (c) => {
    const i = await body(c, z.object({
      amountKobo: z.number().int().positive().max(100_000_000_000), customer: z.string().trim().min(1).max(160), offer: z.enum(OFFERS), kind: z.enum(KINDS),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), leadId: z.string().nullable().optional(), note: z.string().max(500).optional(),
    }));
    if (i.leadId && !db.prepare("select 1 from growth_leads where id = ?").get(i.leadId)) throw badRequest("No such lead.");
    const id = randomId("rev");
    tx(db, () => {
      db.prepare("insert into growth_revenue (id, amount_kobo, customer, offer, kind, lead_id, on_date, note, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, i.amountKobo, i.customer, i.offer, i.kind, i.leadId ?? null, i.date, i.note ?? null, actor(c), now());
      if (i.leadId) db.prepare("update growth_leads set status = 'customer', updated_at = ? where id = ?").run(now(), i.leadId);
    });
    audit(db, actor(c), "growth.revenue.add", id, { amountKobo: i.amountKobo, offer: i.offer });
    return c.json({ id }, 201);
  });
  app.delete(`${P}/revenue/:id`, admin, (c) => {
    db.prepare("delete from growth_revenue where id = ?").run(c.req.param("id"));
    audit(db, actor(c), "growth.revenue.delete", c.req.param("id"));
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------------ metrics

  app.get(`${P}/metrics`, admin, (c) => {
    const t = now();
    const country = c.req.query("country") || "";
    // With a country chosen, everything is scoped to leads in that country; sign-ups and payments with no lead are left out.
    const L = country ? " and lead_id in (select id from growth_leads where country = ?)" : "";
    const La = country ? [country] : [];
    const one = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    const all = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as any[];
    const lagos = "date((at / 1000) + 3600, 'unixepoch')";
    const days = Number(c.req.query("days")) || 14;
    const since = startOfLagosDay(t) - (days - 1) * 86_400_000;
    const weekSince = startOfLagosDay(t) - 8 * 7 * 86_400_000;
    const LW = country ? "where country = ?" : "";   // growth_leads
    const LA = country ? "and country = ?" : "";

    const total = one(`select count(*) n from growth_leads ${LW}`, ...La);
    const contacted = one(`select count(distinct lead_id) n from growth_touches where 1=1 ${L}`, ...La);
    const waitlistLeads = one(`select count(distinct lead_id) n from growth_waitlist where lead_id is not null ${L}`, ...La);
    const paying = one(`select count(distinct lead_id) n from growth_revenue where lead_id is not null ${L}`, ...La);
    const replied = one(`select count(distinct lead_id) n from growth_touches where outcome in ('replied','interested','not_interested') ${L}`, ...La);
    const interested = one(`select count(distinct lead_id) n from growth_touches where outcome = 'interested' ${L}`, ...La);
    const rate = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    const wlTotal = one(`select count(*) n from growth_waitlist where 1=1 ${L}`, ...La);

    return c.json({
      generatedAt: t,
      country: country || null,
      leads: {
        total,
        byCountry: all("select country, count(*) n from growth_leads group by country order by n desc"),
        foundToday: all("select country, count(*) n from growth_leads where found_on = ? group by country", lagosDay(t)),
        foundThisWeek: all("select country, count(*) n from growth_leads where found_on >= ? group by country", lagosDay(t - 6 * 86_400_000)),
        byCountrySegment: all("select country, segment, count(*) n from growth_leads group by country, segment"),
        bySegment: all(`select segment, count(*) n from growth_leads ${LW} group by segment`, ...La),
        byStatus: all(`select status, count(*) n from growth_leads ${LW} group by status`, ...La),
        unassigned: one(`select count(*) n from growth_leads where assigned_to is null ${LA}`, ...La),
      },
      touches: {
        total: one(`select count(*) n from growth_touches where 1=1 ${L}`, ...La),
        perFounderPerDay: all(`select ${lagos} day, coalesce(u.name, 'System') founder, count(*) n from growth_touches t left join users u on u.id = t.by_user where at >= ? ${L.replace(/lead_id/, "t.lead_id")} group by day, founder order by day`, since, ...La),
        perFounderPerWeek: all(`select strftime('%Y-W%W', (at / 1000) + 3600, 'unixepoch') week, coalesce(u.name, 'System') founder, count(*) n from growth_touches t left join users u on u.id = t.by_user where at >= ? ${L.replace(/lead_id/, "t.lead_id")} group by week, founder order by week`, weekSince, ...La),
        byChannel: all(`select channel, count(*) n from growth_touches where 1=1 ${L} group by channel`, ...La),
        followUpsDue: one(`select count(*) n from growth_touches t where next_follow_up is not null and next_follow_up <= ? and at = (select max(at) from growth_touches x where x.lead_id = t.lead_id) ${L.replace(/lead_id/, "t.lead_id")}`, t, ...La),
      },
      rates: { contacted, replied, interested, replyRate: rate(replied, contacted), interestRate: rate(interested, contacted) },
      funnel: [
        { stage: "Leads", n: total }, { stage: "Contacted", n: contacted }, { stage: "Replied", n: replied },
        { stage: "On waitlist", n: waitlistLeads }, { stage: "Paying", n: paying },
      ],
      conversion: {
        leadToWaitlist: rate(waitlistLeads, total),
        waitlistToPaying: rate(one(`select count(distinct r.lead_id) n from growth_revenue r where r.lead_id in (select lead_id from growth_waitlist where lead_id is not null) ${L.replace(/lead_id/, "r.lead_id")}`, ...La), waitlistLeads),
        leadToPaying: rate(paying, total),
      },
      waitlist: {
        total: wlTotal,
        bySource: all(`select source, count(*) n from growth_waitlist where 1=1 ${L} group by source order by n desc`, ...La),
        fromLeads: one(`select count(*) n from growth_waitlist where lead_id is not null ${L}`, ...La),
      },
      mail: { sentToday: sentToday(db, t), dailyCap: dailyCap(), queued: one("select count(*) n from growth_outbox where status = 'queued'"), suppressed: one("select count(*) n from growth_suppressions") },
      revenue: {
        totalKobo: one(`select coalesce(sum(amount_kobo), 0) n from growth_revenue where 1=1 ${L}`, ...La),
        byMonth: all(`select substr(on_date, 1, 7) month, sum(amount_kobo) kobo from growth_revenue where 1=1 ${L} group by month order by month`, ...La),
        byOffer: all(`select offer, sum(amount_kobo) kobo, count(*) n from growth_revenue where 1=1 ${L} group by offer`, ...La).map((r) => ({ ...r, label: OFFER_LABELS[r.offer] ?? r.offer })),
      },
    });
  });
}
