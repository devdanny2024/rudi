import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { authMiddleware, authRoutes, createApp, hashPassword, now, randomId } from "@platform/core";
import { client, testDb } from "@platform/core/testing";
import { growthMigrations, growthImapJob, growthOutreachJob, growthRoutes, pollInbox, smtpProvider, type Mailbox, importWaitlistCsv, runDailyOutreach, runMailCycle, unsubscribeToken, type MailProvider } from "../src/growth/index.js";

const sent: { to: string; subject: string; text: string; headers: Record<string, string> }[] = [];
let failNext = false;
const fake: MailProvider = { name: "fake", async send(m) { if (failNext) { failNext = false; return { ok: false, error: "boom" }; } sent.push(m); return { ok: true }; } };

function setup() {
  const db = testDb(growthMigrations);
  const app = createApp();
  authRoutes(app, db, { appName: "Rudi" });
  growthRoutes(app, db, authMiddleware(db), { provider: () => fake });
  const api = client(app);
  const mkUser = (email: string, name: string, role: string) => {
    const id = randomId("usr");
    db.prepare("insert into users (id, email, name, password_hash, role, created_at) values (?, ?, ?, ?, ?, ?)").run(id, email, name, hashPassword("correct-horse-9"), role, now());
    return id;
  };
  const login = async (email: string) => (await api.post("/auth/login", { email, password: "correct-horse-9" })).data.token as string;
  return { db, app, api, mkUser, login };
}

const CSV = `segment,name,company,role,email,phone,city,source_url,found_at,notes
hosts,Ada Okafor,Lekki Stays,Founder,ada@lekkistays.example,0803 999 0000,Lagos,https://lekkistays.example/contact,2026-12-01,
hosts,Ada O,Lekki Stays,Founder,ADA@lekkistays.example,,Lagos,https://lekkistays.example,2026-12-01,dup email
developers,Tunde Bello,,Engineer,tunde@tunde.example,+2348031234567,Lagos,https://tunde.example,2026-12-01,
developers,Phone dup,,,,08031234567,Lagos,https://x.example,2026-12-01,dup phone
partners,No Reply,Acme Electric,,noreply@acme.example,,Abuja,https://acme.example,2026-12-01,role inbox only
partners,Chidi Eze,Eze Electric,Owner,info@eze.example,0810 000 1111,Abuja,https://eze.example,2026-12-01,
junk,Nobody,Nowhere,,x@y.example,,Lagos,,,bad segment`;

describe("growth admin", () => {
  let s: ReturnType<typeof setup>, token: string, founder2: string;
  beforeEach(async () => {
    sent.length = 0;
    s = setup();
    s.mkUser("f1@rudi.example", "Founder One", "admin");
    founder2 = s.mkUser("f2@rudi.example", "Founder Two", "admin");
    s.mkUser("user@rudi.example", "Regular", "user");
    token = await s.login("f1@rudi.example");
  });

  const importCsv = () => s.api.post("/admin/growth/leads/import", { csv: CSV }, token);

  it("requires the admin role", async () => {
    assert.equal((await s.api.get("/admin/growth/leads")).status, 401);
    const t = await s.login("user@rudi.example");
    assert.equal((await s.api.get("/admin/growth/metrics", t)).status, 403);
  });

  it("imports leads, dedupes by email and phone, drops role inboxes and bad rows", async () => {
    const r = await importCsv();
    assert.equal(r.status, 200);
    // added: Ada, Tunde, Chidi. dup email, dup phone; noreply-only row has no usable contact; junk segment
    assert.equal(r.data.added, 3);
    assert.equal(r.data.duplicates, 2);
    assert.equal(r.data.roleInboxes, 1);
    assert.equal(r.data.invalid, 2);
    const list = await s.api.get("/admin/growth/leads?segment=hosts", token);
    assert.equal(list.data.total, 1);
    assert.equal(list.data.leads[0].phone, "+2348039990000");
    assert.equal((await importCsv()).data.added, 0); // idempotent
  });

  it("filters, assigns, and logs touches that move status forward", async () => {
    await importCsv();
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    assert.equal((await s.api.post(`/admin/growth/leads/${lead.id}/assign`, { userId: founder2 }, token)).status, 200);
    assert.equal((await s.api.get(`/admin/growth/leads?assigned=${founder2}`, token)).data.total, 1);
    assert.equal((await s.api.post(`/admin/growth/leads/${lead.id}/assign`, { userId: "nobody" }, token)).status, 400);
    const follow = now() - 1000;
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "call", outcome: "no_answer", note: "ring later", nextFollowUp: follow }, token);
    assert.equal((await s.api.get("/admin/growth/leads?due=1", token)).data.total, 1);
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "call", outcome: "interested" }, token);
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "whatsapp", outcome: "sent" }, token);
    const d = await s.api.get(`/admin/growth/leads/${lead.id}`, token);
    assert.equal(d.data.lead.status, "interested"); // a later "sent" never moves it back
    assert.equal(d.data.touches.length, 3);
    assert.equal((await s.api.get("/admin/growth/leads?due=1", token)).data.total, 0);
  });

  it("renders templates and runs a day 0/3/7 sequence, with footer and unsubscribe link", async () => {
    await importCsv();
    const tpl = await s.api.post("/admin/growth/mail/templates", { name: "Intro", subject: "Hi {{first_name}} at {{company}}", body: "Hello {{first_name}}, try Rudi: {{ref_link}}" }, token);
    const tpl2 = await s.api.post("/admin/growth/mail/templates", { name: "Nudge", subject: "Re: Rudi", body: "Still keen, {{first_name}}?" }, token);
    const seq = await s.api.post("/admin/growth/mail/sequences", {
      name: "Hosts", steps: [{ day: 7, templateId: tpl2.data.template.id }, { day: 0, templateId: tpl.data.template.id }, { day: 3, templateId: tpl2.data.template.id }],
    }, token);
    assert.deepEqual(seq.data.sequence.steps.map((x: any) => x.day_offset), [0, 3, 7]);
    const en = await s.api.post(`/admin/growth/mail/sequences/${seq.data.sequence.id}/enrol`, { filter: { segment: "hosts" } }, token);
    assert.equal(en.data.enrolled, 1);

    const day0 = await runMailCycle(s.db, fake);
    assert.equal(day0.sent, 1);
    const m = sent[0]!;
    assert.equal(m.to, "ada@lekkistays.example");
    assert.equal(m.subject, "Hi Ada at Lekki Stays");
    assert.match(m.text, /\?ref=[a-z0-9]{7}&utm_source=cold_email/);
    assert.match(m.text, /\/growth\/unsubscribe\?t=/);
    assert.match(m.headers["List-Unsubscribe"]!, /^<http.*unsubscribe\?t=/);
    assert.doesNotMatch(m.text, /<img|pixel/i);

    assert.equal((await runMailCycle(s.db, fake)).sent, 0); // nothing new until day 3
    const later = now() + 3.5 * 86_400_000;
    assert.equal((await runMailCycle(s.db, fake, later)).sent, 1);
    assert.equal((await runMailCycle(s.db, fake, now() + 8 * 86_400_000)).sent, 1);
    assert.equal(sent.length, 3);
    assert.equal((await s.api.get("/admin/growth/mail/sequences", token)).data.sequences[0].enrolments.done, 1);
  });

  it("a reply stops the sequence", async () => {
    await importCsv();
    const t1 = (await s.api.post("/admin/growth/mail/templates", { name: "A", subject: "a", body: "b" }, token)).data.template.id;
    const seq = (await s.api.post("/admin/growth/mail/sequences", { name: "S", steps: [{ day: 0, templateId: t1 }, { day: 3, templateId: t1 }] }, token)).data.sequence.id;
    await s.api.post(`/admin/growth/mail/sequences/${seq}/enrol`, { filter: { segment: "hosts" } }, token);
    await runMailCycle(s.db, fake);
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "email", outcome: "replied" }, token);
    assert.equal((await runMailCycle(s.db, fake, now() + 4 * 86_400_000)).sent, 0);
  });

  it("unsubscribe link suppresses, blocks future mail, and rejects forged tokens", async () => {
    await importCsv();
    const t1 = (await s.api.post("/admin/growth/mail/templates", { name: "A", subject: "a", body: "b" }, token)).data.template.id;
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    await s.api.post("/admin/growth/mail/queue", { templateId: t1, leadIds: [lead.id] }, token);
    assert.equal((await s.api.get("/growth/unsubscribe?t=bogus.token")).status, 400);
    const ok = await s.api.get(`/growth/unsubscribe?t=${unsubscribeToken("Ada@LekkiStays.example")}`);
    assert.equal(ok.status, 200);
    assert.equal((await s.api.post(`/growth/unsubscribe?t=${unsubscribeToken("ada@lekkistays.example")}`)).status, 200); // one-click, idempotent
    const sup = (await s.api.get("/admin/growth/mail/suppressions", token)).data.suppressions;
    assert.equal(sup.length, 1);
    assert.equal(sup[0].email, "ada@lekkistays.example");
    assert.equal((await runMailCycle(s.db, fake)).sent, 0); // queued mail was cancelled
    assert.equal((await s.api.post("/admin/growth/mail/queue", { templateId: t1, leadIds: [lead.id] }, token)).data.queued, 0);
    assert.equal((await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data.lead.status, "unsubscribed");
    // re-import never resurrects an opted-out address
    const r = await s.api.post("/admin/growth/leads/import", { csv: "segment,name,company,email\nhosts,Ada,New Co,ada@lekkistays.example" }, token);
    assert.equal(r.data.added, 0);
  });

  it("a bounce suppresses; the daily cap holds; failures are recorded not retried silently", async () => {
    process.env.GROWTH_DAILY_CAP = "2";
    try {
      const rows = ["segment,name,company,email"];
      for (let i = 0; i < 5; i++) rows.push(`hosts,Host ${i},Co ${i},h${i}@host${i}.example`);
      await s.api.post("/admin/growth/leads/import", { csv: rows.join("\n") }, token);
      const t1 = (await s.api.post("/admin/growth/mail/templates", { name: "A", subject: "a", body: "b" }, token)).data.template.id;
      const ids = (await s.api.get("/admin/growth/leads", token)).data.leads.map((l: any) => l.id);
      await s.api.post("/admin/growth/mail/queue", { templateId: t1, leadIds: ids }, token);
      failNext = true;
      const r1 = await runMailCycle(s.db, fake);
      assert.deepEqual([r1.sent, r1.failed], [2, 1]);
      assert.equal(r1.capped, true);
      assert.equal((await runMailCycle(s.db, fake)).sent, 0); // cap reached for today
      assert.equal((await s.api.get("/admin/growth/mail/status", token)).data.sentToday, 2);
      assert.equal((await s.api.get("/admin/growth/mail/outbox?status=failed", token)).data.outbox.length, 1);
      // a bounce logged by a founder suppresses that address
      await s.api.post(`/admin/growth/leads/${ids[0]}/touches`, { channel: "email", outcome: "bounced" }, token);
      const sup = (await s.api.get("/admin/growth/mail/suppressions", token)).data.suppressions;
      assert.equal(sup[0].reason, "bounced");
    } finally { delete process.env.GROWTH_DAILY_CAP; }
  });

  it("imports waitlist exports, attributes source and links to the lead", async () => {
    await importCsv();
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    const csv = [
      "createdAt,email,seg,first,country,referrer,updatedAt,ref,source",
      `2026-12-05T10:00:00.000Z,ada@lekkistays.example,property,Ada,NG,,,${lead.code},cold_email`,
      "2026-12-05T11:00:00.000Z,someone@gmail.example,resident,Sam,NG,,,,",
      "2026-12-05T12:00:00.000Z,tw@x.example,household,Tee,NG,,,,instagram",
    ].join("\n");
    assert.deepEqual(importWaitlistCsv(s.db, csv), { rows: 3, added: 3 });
    assert.deepEqual(importWaitlistCsv(s.db, csv), { rows: 3, added: 0 });
    const w = (await s.api.get("/admin/growth/waitlist", token)).data;
    const by = Object.fromEntries(w.bySource.map((r: any) => [r.source, r.n]));
    assert.deepEqual(by, { cold_email: 1, site: 1, social: 1 });
    assert.equal((await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data.lead.status, "waitlisted");
    // pull from the landing site uses env and never leaks the key
    process.env.WAITLIST_EXPORT_URL = "https://landing.example/api/waitlist";
    process.env.WAITLIST_ADMIN_KEY = "super-secret-key";
    try {
      const { pullWaitlist } = await import("../src/growth/index.js");
      let auth = "";
      const r = await pullWaitlist(s.db, (async (_u: any, init: any) => { auth = init.headers.authorization; return new Response(csv.replace("tw@x.example", "new@x.example")); }) as any);
      assert.equal(auth, "Bearer super-secret-key");
      assert.equal(r.added, 1);
    } finally { delete process.env.WAITLIST_EXPORT_URL; delete process.env.WAITLIST_ADMIN_KEY; }
  });

  it("tracks revenue in kobo and reports the funnel, rates and exports", async () => {
    await importCsv();
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "call", outcome: "interested" }, token);
    await s.api.post(`/admin/growth/leads/${(await s.api.get("/admin/growth/leads?q=Tunde", token)).data.leads[0].id}/touches`, { channel: "email", outcome: "no_answer" }, token);
    importWaitlistCsv(s.db, `createdAt,email,seg,first,ref,source\n2026-12-05T10:00:00.000Z,ada@lekkistays.example,property,Ada,${lead.code},cold_email`);
    assert.equal((await s.api.post("/admin/growth/revenue", { amountKobo: 1.5, customer: "x", offer: "connect", kind: "monthly", date: "2026-12-06" }, token)).status, 400);
    assert.equal((await s.api.post("/admin/growth/revenue", { amountKobo: 25_000_00, customer: "Lekki Stays", offer: "properties", kind: "setup_fee", date: "2026-12-06", leadId: lead.id }, token)).status, 201);
    await s.api.post("/admin/growth/revenue", { amountKobo: 5_000_00, customer: "Walk-in", offer: "starter_kit", kind: "hardware", date: "2027-01-03" }, token);
    const m = (await s.api.get("/admin/growth/metrics", token)).data;
    assert.equal(m.leads.total, 3);
    assert.equal(m.funnel.map((f: any) => f.n).join(), "3,2,1,1,1");
    assert.equal(m.rates.interestRate, 50);
    assert.equal(m.conversion.waitlistToPaying, 100);
    assert.equal(m.revenue.totalKobo, 3_000_000);
    assert.deepEqual(m.revenue.byMonth.map((r: any) => r.month), ["2026-12", "2027-01"]);
    assert.equal(m.revenue.byOffer.find((r: any) => r.offer === "properties").label, "Rudi for Properties");
    assert.equal(m.touches.perFounderPerDay[0].founder, "Founder One");
    const csv = await s.app.request("/admin/growth/export/leads.csv", { headers: { authorization: `Bearer ${token}` } });
    assert.match(csv.headers.get("content-type")!, /text\/csv/);
    assert.match(await csv.text(), /Lekki Stays/);
  });

  it("keeps a country on every lead, normalises local phones per country, and filters metrics by country", async () => {
    const csv = [
      "segment,country,name,company,email,phone,city",
      "hosts,Ghana,,Accra Stays,hello@accrastays.example,024 123 4567,Accra",
      "hosts,Rwanda,,Kigali Homes,,078 123 4567,Kigali",
      "partners,South Africa,,Cape Smart,info@capesmart.example,082 555 1234,Cape Town",
      "hosts,,,Lagos Co,info@lagosco.example,,Lagos",
    ].join("\n");
    const r = await s.api.post("/admin/growth/leads/import", { csv }, token);
    assert.equal(r.data.added, 4);
    const gh = (await s.api.get("/admin/growth/leads?country=Ghana", token)).data.leads;
    assert.equal(gh.length, 1);
    assert.equal(gh[0].phone, "+233241234567");
    assert.equal((await s.api.get("/admin/growth/leads?q=Kigali", token)).data.leads[0].phone, "+250781234567");
    assert.equal((await s.api.get("/admin/growth/leads?q=Cape", token)).data.leads[0].phone, "+27825551234");
    assert.equal((await s.api.get("/admin/growth/leads?q=Lagos%20Co", token)).data.leads[0].country, "Nigeria"); // default
    const all = (await s.api.get("/admin/growth/metrics", token)).data;
    assert.equal(all.leads.total, 4);
    assert.deepEqual(Object.fromEntries(all.leads.byCountry.map((x: any) => [x.country, x.n])), { Nigeria: 1, Ghana: 1, Rwanda: 1, "South Africa": 1 });
    const za = (await s.api.get("/admin/growth/metrics?country=South%20Africa", token)).data;
    assert.equal(za.leads.total, 1);
    assert.equal(za.leads.bySegment[0].segment, "partners");
    const lead = (await s.api.get("/admin/growth/leads?country=Ghana", token)).data.leads[0];
    await s.api.post(`/admin/growth/leads/${lead.id}/touches`, { channel: "call", outcome: "interested" }, token);
    assert.equal((await s.api.get("/admin/growth/metrics?country=Ghana", token)).data.rates.contacted, 1);
    assert.equal((await s.api.get("/admin/growth/metrics?country=Rwanda", token)).data.rates.contacted, 0);
    const csvOut = await s.app.request("/admin/growth/export/leads.csv?country=Ghana", { headers: { authorization: `Bearer ${token}` } });
    assert.match(await csvOut.text(), /country/);
  });

  it("lets the finder job import with a service token, tags the run date, and reports found today / this week", async () => {
    const csv = "segment,country,company,email,city\nhosts,Ghana,Accra Stays,hi@accrastays.example,Accra";
    assert.equal((await s.api.post("/admin/growth/leads/import", { csv }, "nope-not-a-token")).status, 401);
    process.env.GROWTH_IMPORT_TOKEN = "service-token-0123456789";
    try {
      assert.equal((await s.api.post("/admin/growth/leads/import", { csv }, "wrong-token-0123456789")).status, 401);
      const ok = await s.api.post("/admin/growth/leads/import", { csv }, "service-token-0123456789");
      assert.equal(ok.data.added, 1);
      const old = await s.api.post("/admin/growth/leads/import", { csv: "segment,country,company,email\nhosts,Rwanda,Kigali Co,a@kigali.example", runDate: "2020-01-01" }, "service-token-0123456789");
      assert.equal(old.data.added, 1);
      // the token cannot read anything
      assert.equal((await s.api.get("/admin/growth/leads", "service-token-0123456789")).status, 401);
    } finally { delete process.env.GROWTH_IMPORT_TOKEN; }
    const m = (await s.api.get("/admin/growth/metrics", token)).data;
    assert.deepEqual(m.leads.foundToday, [{ country: "Ghana", n: 1 }]);
    assert.deepEqual(m.leads.foundThisWeek, [{ country: "Ghana", n: 1 }]);
    assert.equal(m.leads.total, 2);
  });

  it("daily outreach does nothing unless switched on, then enrols, sends day 0 within the cap, and follows up", async () => {
    await importCsv();
    const t1 = (await s.api.post("/admin/growth/mail/templates", { name: "A", subject: "a {{first_name}}", body: "b" }, token)).data.template.id;
    const seq = (await s.api.post("/admin/growth/mail/sequences", { name: "Auto", autoSegments: "*", steps: [{ day: 0, templateId: t1 }, { day: 3, templateId: t1 }, { day: 7, templateId: t1 }] }, token)).data.sequence;
    assert.equal(seq.auto_segments, "*");
    // off by default: no env switch, no provider
    assert.equal((await runDailyOutreach(s.db, { provider: fake })).ran, false);
    process.env.GROWTH_SENDING_ENABLED = "true";
    assert.equal((await runDailyOutreach(s.db, { provider: fake })).ran, false); // switch on but no real provider
    process.env.RESEND_API_KEY = "re_test_dummy";
    process.env.GROWTH_DAILY_CAP = "2";
    try {
      const r = await runDailyOutreach(s.db, { provider: fake });
      assert.equal(r.ran, true);
      assert.equal(r.enrolled, 2); // only as many as the cap has room for (3 leads have email)
      assert.equal(sent.length, 2);
      // a bounced lead is never mailed
      const later = now() + 3.2 * 86_400_000;
      process.env.GROWTH_DAILY_CAP = "5";
      const r2 = await runDailyOutreach(s.db, { provider: fake, t: later });
      assert.equal(r2.enrolled, 1);       // the third lead
      assert.equal(r2.sent, 3);           // 2 follow-ups (day 3) + 1 new day 0
      // the scheduler job also stays quiet when sending is off
      delete process.env.GROWTH_SENDING_ENABLED;
      const before = sent.length;
      await growthOutreachJob(s.db, { provider: fake }).run();
      assert.equal(sent.length, before);
    } finally { delete process.env.GROWTH_SENDING_ENABLED; delete process.env.RESEND_API_KEY; delete process.env.GROWTH_DAILY_CAP; }
  });

  it("auto-assigns evenly between founders", async () => {
    await importCsv();
    await s.api.post("/admin/growth/leads/auto-assign", {}, token);
    const m = (await s.api.get("/admin/growth/metrics", token)).data;
    assert.equal(m.leads.unassigned, 0);
    const a = (await s.api.get(`/admin/growth/leads?assigned=${founder2}`, token)).data.total;
    assert.ok(a === 1 || a === 2);
  });

  // ---------------------------------------------------------------- IMAP + SMTP

  const crlf = (t: string) => t.replace(/\n/g, "\r\n");
  const mailbox = (mails: { uid: number; raw: string }[]): Mailbox => ({ async fetchSince(last) { return { uidValidity: "1", mails: mails.filter((m) => m.uid > last) }; } });

  async function sendOne(email = "ada@lekkistays.example") {
    await importCsv();
    const t1 = (await s.api.post("/admin/growth/mail/templates", { name: "A", subject: "Hello", body: "Hi {{first_name}}" }, token)).data.template.id;
    const lead = (await s.api.get(`/admin/growth/leads?q=${email}`, token)).data.leads[0];
    await s.api.post("/admin/growth/mail/queue", { templateId: t1, leadIds: [lead.id] }, token);
    await runMailCycle(s.db, fake);
    const mid = (s.db.prepare("select message_id from growth_outbox where lead_id = ?").get(lead.id) as { message_id: string }).message_id;
    return { lead, mid };
  }

  it("SMTP provider sends through a fake transport with MAIL_FROM, Message-ID and unsubscribe headers", async () => {
    process.env.MAIL_FROM = "Rudi <hello@rudi.example>";
    try {
      const calls: any[] = [];
      const p = smtpProvider({ host: "smtp.example", port: 587, user: "u", pass: "p" }, { sendMail: async (m) => { calls.push(m); return {}; } });
      const r = await p.send({ to: "x@y.example", subject: "S", text: "T", headers: { "List-Unsubscribe": "<https://u>" }, messageId: "<abc@rudi.example>" });
      assert.equal(r.ok, true);
      assert.equal(calls[0].from, "Rudi <hello@rudi.example>");
      assert.equal(calls[0].messageId, "<abc@rudi.example>");
      assert.equal(calls[0].headers["List-Unsubscribe"], "<https://u>");
      const bad = await smtpProvider("smtp://x", { sendMail: async () => { throw new Error("550 nope"); } }).send({ to: "a@b.c", subject: "s", text: "t", headers: {} });
      assert.deepEqual([bad.ok, bad.error], [false, "550 nope"]);
      // sent mail records its Message-ID for reply matching, and it uses the sender's domain
      const { mid } = await sendOne();
      assert.match(mid, /^<out_[^@]+@rudi\.example>$/);
    } finally { delete process.env.MAIL_FROM; }
  });

  it("IMAP: a reply (matched by In-Reply-To) marks the lead replied and stops its sequence; auto-replies do not", async () => {
    const { lead, mid } = await sendOne();
    const seq = (await s.api.post("/admin/growth/mail/sequences", { name: "S", steps: [{ day: 0, templateId: (await s.api.get("/admin/growth/mail/templates", token)).data.templates[0].id }, { day: 3, templateId: (await s.api.get("/admin/growth/mail/templates", token)).data.templates[0].id }] }, token)).data.sequence.id;
    await s.api.post(`/admin/growth/mail/sequences/${seq}/enrol`, { leadIds: [lead.id] }, token);
    const auto = crlf(`From: Ada <ada@lekkistays.example>\nTo: hello@rudi.example\nSubject: Automatic reply: Hello\nMessage-ID: <auto1@x>\nIn-Reply-To: ${mid}\nAuto-Submitted: auto-replied\n\nI am away until Monday.`);
    const reply = crlf(`From: "Ada Okafor" <someone.else@lekkistays.example>\nTo: hello@rudi.example\nSubject: Re: Hello\nMessage-ID: <r1@x>\nIn-Reply-To: ${mid}\nReferences: ${mid}\n\nSounds interesting, can you call me tomorrow?\n\nOn Mon, 7 Dec 2026 at 10:00, Rudi wrote:\n> Hi Ada`);
    const box = mailbox([{ uid: 1, raw: auto }, { uid: 2, raw: reply }]);
    const r = await pollInbox(s.db, box);
    assert.deepEqual([r.fetched, r.autoReplies, r.replies], [2, 1, 1]);
    const d = (await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data;
    assert.equal(d.lead.status, "replied");
    assert.match(d.touches[0].note, /call me tomorrow/);
    assert.doesNotMatch(d.touches[0].note, /wrote/);
    assert.equal((s.db.prepare("select status from growth_enrolments where lead_id = ?").get(lead.id) as any).status, "stopped");
    // polling again handles nothing twice
    assert.equal((await pollInbox(s.db, box)).fetched, 0);
    assert.equal((s.db.prepare("select count(*) n from growth_touches where outcome = 'replied'").get() as any).n, 1);
  });

  it("IMAP: a reply from the lead's address (no In-Reply-To) is matched by sender", async () => {
    await importCsv();
    const raw = crlf(`From: ada@lekkistays.example\nSubject: question\nMessage-ID: <q1@x>\n\nHow much does it cost?`);
    assert.equal((await pollInbox(s.db, mailbox([{ uid: 5, raw }]))).replies, 1);
    const lead = (await s.api.get("/admin/growth/leads?q=Ada", token)).data.leads[0];
    assert.equal(lead.status, "replied");
    const stranger = crlf(`From: nobody@elsewhere.example\nSubject: hi\nMessage-ID: <q2@x>\n\nhello`);
    assert.equal((await pollInbox(s.db, mailbox([{ uid: 6, raw: stranger }]))).unmatched, 1);
  });

  it("IMAP: a hard bounce (DSN) marks the lead bounced and suppresses; a soft bounce does not", async () => {
    const { lead } = await sendOne();
    const dsn = (status: string, id: string) => crlf(`From: MAILER-DAEMON@mx.example\nTo: hello@rudi.example\nSubject: Undelivered Mail Returned to Sender\nMessage-ID: <${id}@mx>\nContent-Type: multipart/report; report-type=delivery-status; boundary="BB"\n\n--BB\nContent-Type: text/plain\n\nYour message could not be delivered.\n\n--BB\nContent-Type: message/delivery-status\n\nReporting-MTA: dns; mx.example\n\nFinal-Recipient: rfc822; ADA@lekkistays.example\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; 550 user unknown\n\n--BB--`);
    assert.equal((await pollInbox(s.db, mailbox([{ uid: 1, raw: dsn("4.2.2", "d0") }]))).bounces, 0);
    assert.equal((await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data.lead.status, "contacted");
    assert.equal((await pollInbox(s.db, mailbox([{ uid: 2, raw: dsn("5.1.1", "d1") }]))).bounces, 1);
    const d = (await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data;
    assert.equal(d.lead.status, "bounced");
    assert.equal(d.suppressed, true);
    assert.equal((await s.api.get("/admin/growth/mail/suppressions", token)).data.suppressions[0].reason, "bounced");
  });

  it("IMAP: 'remove me' replies suppress the address; the watcher job is quiet without IMAP settings", async () => {
    const { lead, mid } = await sendOne();
    const raw = crlf(`From: ada@lekkistays.example\nSubject: Re: Hello\nMessage-ID: <u1@x>\nIn-Reply-To: ${mid}\n\nPlease remove me from your list.`);
    assert.equal((await pollInbox(s.db, mailbox([{ uid: 1, raw }]))).unsubscribes, 1);
    const d = (await s.api.get(`/admin/growth/leads/${lead.id}`, token)).data;
    assert.equal(d.lead.status, "unsubscribed");
    assert.equal(d.suppressed, true);
    let called = 0;
    await growthImapJob(s.db).run(); // no IMAP_HOST: returns without connecting
    await growthImapJob(s.db, { mailbox: { async fetchSince() { called++; return { uidValidity: "1", mails: [] }; } } }).run();
    assert.equal(called, 1);
  });
});
