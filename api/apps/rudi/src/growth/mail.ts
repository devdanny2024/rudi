import { env, envInt, hmac, isProd, now, randomId, safeEqual, tx, type DB } from "@platform/core";

// ------------------------------------------------------------------ unsubscribe tokens

const secret = () => {
  const s = env("GROWTH_SECRET") || env("DATA_ENCRYPTION_KEY");
  if (s) return s;
  if (isProd()) throw new Error("GROWTH_SECRET (or DATA_ENCRYPTION_KEY) is required in production");
  return "rudi-growth-dev-secret";
};

/** Signed, not encrypted: base64url(email).hmac. Anyone holding it can only opt that one address out. */
export function unsubscribeToken(email: string): string {
  const e = Buffer.from(email.toLowerCase()).toString("base64url");
  return `${e}.${hmac(secret(), `unsub:${e}`).slice(0, 32)}`;
}

export function readUnsubscribeToken(token: string): string | null {
  const [e, sig] = token.split(".");
  if (!e || !sig || !safeEqual(sig, hmac(secret(), `unsub:${e}`).slice(0, 32))) return null;
  try { return Buffer.from(e, "base64url").toString("utf8"); } catch { return null; }
}

const publicBase = () => env("GROWTH_PUBLIC_URL", "http://localhost:4460").replace(/\/$/, "");
export const unsubscribeUrl = (email: string) => `${publicBase()}/growth/unsubscribe?t=${unsubscribeToken(email)}`;

// ------------------------------------------------------------------ suppression

export function suppress(db: DB, email: string, reason: string, source?: string) {
  const e = email.trim().toLowerCase();
  tx(db, () => {
    db.prepare("insert into growth_suppressions (email, reason, source, at) values (?, ?, ?, ?) on conflict(email) do nothing").run(e, reason, source ?? null, now());
    const status = reason === "bounced" ? "bounced" : "unsubscribed";
    db.prepare("update growth_leads set status = ?, updated_at = ? where email = ? and status not in ('customer')").run(status, now(), e);
    db.prepare("update growth_outbox set status = 'cancelled', error = ? where to_email = ? and status = 'queued'").run(reason, e);
    db.prepare("update growth_enrolments set status = 'stopped' where status = 'active' and lead_id in (select id from growth_leads where email = ?)").run(e);
  });
}

export const isSuppressed = (db: DB, email: string) => !!db.prepare("select 1 from growth_suppressions where email = ?").get(email.trim().toLowerCase());

// ------------------------------------------------------------------ templates

export type LeadVars = { id?: string; code?: string; name?: string | null; company?: string | null; role?: string | null; city?: string | null; email?: string | null };

export const VARIABLES = ["first_name", "name", "company", "role", "city", "ref_link", "sender_name"] as const;

export const landingUrl = (code?: string) => {
  const base = env("GROWTH_LANDING_URL", "https://rudi-landing.vercel.app").replace(/\/$/, "");
  return code ? `${base}/?ref=${encodeURIComponent(code)}&utm_source=cold_email` : base;
};

export function renderTemplate(text: string, lead: LeadVars, extra: { sender_name?: string } = {}): string {
  const first = (lead.name ?? "").trim().split(/\s+/)[0] ?? "";
  const vars: Record<string, string> = {
    first_name: first || "there",
    name: lead.name?.trim() || "there",
    company: lead.company?.trim() || "your business",
    role: lead.role?.trim() || "",
    city: lead.city?.trim() || "",
    ref_link: landingUrl(lead.code),
    sender_name: extra.sender_name || env("GROWTH_SENDER_NAME", "The Rudi team"),
  };
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k: string) => vars[k] ?? "");
}

/** Every message ends with who sent it and a one-click opt-out. Added at queue time so no template can leave it out. */
export function withFooter(bodyText: string, email: string): string {
  const addr = env("GROWTH_SENDER_ADDRESS");
  return `${bodyText.trimEnd()}\n\n--\nYou are getting this because your business publishes this address for enquiries. We will not email you again if you opt out: ${unsubscribeUrl(email)}\nOr just reply "stop".${addr ? `\n${addr}` : ""}\n`;
}

// ------------------------------------------------------------------ providers

export type OutMail = { to: string; subject: string; text: string; headers: Record<string, string>; messageId?: string };
export type MailProvider = { name: string; send(m: OutMail): Promise<{ ok: boolean; error?: string }> };

const from = () => env("GROWTH_MAIL_FROM") || env("MAIL_FROM") || "Rudi <hello@example.com>";
const senderDomain = () => (from().match(/@([^>\s]+)/)?.[1] ?? "rudi.local");

export const logProvider: MailProvider = {
  name: "log",
  async send(m) {
    console.log(`[growth-mail:log-only] to=${m.to} subject=${m.subject}`);
    return { ok: true };
  },
};

type Transport = { sendMail(m: Record<string, unknown>): Promise<unknown> };

/** SMTP through nodemailer. `target` is an SMTP URL, or host/port/user/pass; `transport` lets tests inject a fake. */
export function smtpProvider(target: string | { host: string; port: number; user?: string; pass?: string }, transport?: Transport): MailProvider {
  let t: Transport | undefined = transport;
  return {
    name: "smtp",
    async send(m) {
      try {
        t ??= (await import("nodemailer")).default.createTransport(
          typeof target === "string" ? target : { host: target.host, port: target.port, secure: target.port === 465, auth: target.user ? { user: target.user, pass: target.pass } : undefined },
        ) as Transport;
        await t.sendMail({ from: from(), to: m.to, subject: m.subject, text: m.text, headers: m.headers, ...(m.messageId ? { messageId: m.messageId } : {}) });
        return { ok: true };
      } catch (e) { return { ok: false, error: String((e as Error).message ?? e).slice(0, 300) }; }
    },
  };
}

export function resendProvider(key: string, fetchImpl: typeof fetch = fetch): MailProvider {
  return {
    name: "resend",
    async send(m) {
      try {
        const r = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ from: from(), to: [m.to], subject: m.subject, text: m.text, headers: { ...m.headers, ...(m.messageId ? { "Message-ID": m.messageId } : {}) } }),
        });
        return r.ok ? { ok: true } : { ok: false, error: `resend ${r.status}` };
      } catch (e) { return { ok: false, error: String((e as Error).message ?? e).slice(0, 300) }; }
    },
  };
}

/** SMTP_URL, or SMTP_HOST/PORT/USER/PASS, wins; then RESEND_API_KEY; otherwise log-only (nothing leaves the machine). */
export function providerFromEnv(): MailProvider {
  if (env("SMTP_URL")) return smtpProvider(env("SMTP_URL"));
  if (env("SMTP_HOST")) return smtpProvider({ host: env("SMTP_HOST"), port: envInt("SMTP_PORT", 587), user: env("SMTP_USER"), pass: env("SMTP_PASS") });
  if (env("RESEND_API_KEY")) return resendProvider(env("RESEND_API_KEY"));
  return logProvider;
}

// ------------------------------------------------------------------ queueing + sending

export const dailyCap = () => envInt("GROWTH_DAILY_CAP", 40);
const DAY = 86_400_000;
/** Sends are counted per Lagos day (UTC+1). */
export const dayStart = (t: number) => Math.floor((t + 3600_000) / DAY) * DAY - 3600_000;
export const sentToday = (db: DB, t = now()) => (db.prepare("select count(*) n from growth_outbox where status = 'sent' and sent_at >= ?").get(dayStart(t)) as { n: number }).n;

type LeadRow = { id: string; code: string; name: string | null; company: string | null; role: string | null; city: string | null; email: string | null; status: string };

/** Queue one message. Returns null when the contact can't be emailed (no address, suppressed, opted out, bounced). */
export function queueEmail(db: DB, lead: LeadRow, tpl: { id: string; subject: string; body: string }, o: { enrolmentId?: string; stepNo?: number; at?: number; sender?: string } = {}): string | null {
  if (!lead.email || isSuppressed(db, lead.email)) return null;
  if (["unsubscribed", "bounced", "not_interested", "customer"].includes(lead.status)) return null;
  const id = randomId("out");
  const t = now();
  const r = db.prepare(
    `insert into growth_outbox (id, lead_id, enrolment_id, step_no, template_id, to_email, subject, body, status, scheduled_at, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?) on conflict do nothing`,
  ).run(id, lead.id, o.enrolmentId ?? null, o.stepNo ?? null, tpl.id, lead.email.toLowerCase(),
    renderTemplate(tpl.subject, lead, { sender_name: o.sender }), withFooter(renderTemplate(tpl.body, lead, { sender_name: o.sender }), lead.email), o.at ?? t, t);
  return r.changes ? id : null;
}

/** Turn due sequence steps (day 0, 3, 7...) into queued outbox rows. Safe to call repeatedly. */
export function queueDue(db: DB, t = now()): number {
  const rows = db.prepare(
    `select e.id eid, e.started_at, l.id lid, l.code, l.name, l.company, l.role, l.city, l.email, l.status,
            s.step_no, s.day_offset, tp.id tid, tp.subject, tp.body
       from growth_enrolments e
       join growth_sequences q on q.id = e.sequence_id and q.active = 1
       join growth_leads l on l.id = e.lead_id
       join growth_sequence_steps s on s.sequence_id = e.sequence_id
       join growth_templates tp on tp.id = s.template_id
      where e.status = 'active' and e.started_at + s.day_offset * ${DAY} <= ?
      order by e.started_at, s.step_no`,
  ).all(t) as any[];
  let n = 0;
  for (const r of rows) {
    const done = db.prepare("select 1 from growth_outbox where enrolment_id = ? and step_no = ?").get(r.eid, r.step_no);
    if (done) continue;
    const id = queueEmail(db, r, { id: r.tid, subject: r.subject, body: r.body }, { enrolmentId: r.eid, stepNo: r.step_no, at: r.started_at + r.day_offset * DAY });
    if (id) n++;
  }
  // an enrolment is done once every step has an outbox row
  db.prepare(
    `update growth_enrolments set status = 'done' where status = 'active' and
       (select count(*) from growth_sequence_steps s where s.sequence_id = growth_enrolments.sequence_id) <=
       (select count(*) from growth_outbox o where o.enrolment_id = growth_enrolments.id)`,
  ).run();
  return n;
}

export type SendResult = { sent: number; failed: number; skipped: number; capped: boolean; provider: string };

/** Send queued mail up to today's cap. Suppressed or bounced addresses are skipped here too, as a last check. */
export async function sendQueued(db: DB, provider: MailProvider, o: { t?: number; limit?: number } = {}): Promise<SendResult> {
  const t = o.t ?? now();
  const cap = dailyCap();
  let room = cap - sentToday(db, t);
  const res: SendResult = { sent: 0, failed: 0, skipped: 0, capped: false, provider: provider.name };
  const rows = db.prepare("select * from growth_outbox where status = 'queued' and scheduled_at <= ? order by scheduled_at limit ?").all(t, o.limit ?? 500) as any[];
  for (const r of rows) {
    if (isSuppressed(db, r.to_email)) {
      db.prepare("update growth_outbox set status = 'skipped', error = 'suppressed' where id = ?").run(r.id);
      res.skipped++; continue;
    }
    if (room <= 0) { res.capped = true; break; }
    const messageId = `<${r.id}.${Date.now().toString(36)}@${senderDomain()}>`;
    const out = await provider.send({
      messageId,
      to: r.to_email, subject: r.subject, text: r.body,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl(r.to_email)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    if (out.ok) {
      room--; res.sent++;
      tx(db, () => {
        db.prepare("update growth_outbox set status = 'sent', provider = ?, sent_at = ?, error = null, message_id = ? where id = ?").run(provider.name, t, messageId, r.id);
        if (r.lead_id) {
          db.prepare("insert into growth_touches (id, lead_id, channel, by_user, outcome, note, at) values (?, ?, 'email', null, 'sent', ?, ?)")
            .run(randomId("tch"), r.lead_id, `${r.subject}${provider.name === "log" ? " (log only, not delivered)" : ""}`, t);
          db.prepare("update growth_leads set status = 'contacted', updated_at = ? where id = ? and status = 'new'").run(t, r.lead_id);
        }
      });
    } else {
      res.failed++;
      db.prepare("update growth_outbox set status = 'failed', provider = ?, error = ? where id = ?").run(provider.name, out.error ?? "failed", r.id);
    }
  }
  return res;
}

/** The whole cycle a scheduler or the admin button runs: queue what is due, then send within the cap. */
export async function runMailCycle(db: DB, provider: MailProvider = providerFromEnv(), t = now()) {
  const queued = queueDue(db, t);
  return { queued, ...(await sendQueued(db, provider, { t })) };
}

/** True only when a real provider is configured (SMTP_URL or RESEND_API_KEY). Log-only does not count. */
export const hasRealProvider = () => !!(env("SMTP_URL") || env("SMTP_HOST") || env("RESEND_API_KEY"));
/** The founders' master switch for unattended sending. */
export const sendingEnabled = () => env("GROWTH_SENDING_ENABLED") === "true" && hasRealProvider();
