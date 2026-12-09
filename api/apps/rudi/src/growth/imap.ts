import { env, envInt, now, type DB } from "@platform/core";
import { applyTouch } from "./touch.js";
import { suppress } from "./mail.js";

// ------------------------------------------------------------------ a small RFC 822 reader (headers, text body, DSN fields)

export type Parsed = {
  messageId: string | null; inReplyTo: string[]; references: string[]; from: string; fromName: string; subject: string;
  headers: Record<string, string>; contentType: string; text: string; failedRecipients: string[]; status: string | null;
};

const unfold = (h: string) => h.replace(/\r?\n[ \t]+/g, " ");
function headerMap(block: string) {
  const m: Record<string, string> = {};
  for (const line of unfold(block).split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) m[line.slice(0, i).trim().toLowerCase()] ??= line.slice(i + 1).trim();
  }
  return m;
}
const ids = (v = "") => [...v.matchAll(/<[^<>\s]+>/g)].map((x) => x[0]);
const addrOf = (v = "") => (v.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] ?? v.match(/[^\s<>"',;]+@[^\s<>"',;]+/)?.[0] ?? "").toLowerCase();

function decodeBody(body: string, enc: string) {
  if (/quoted-printable/i.test(enc)) return body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
  if (/base64/i.test(enc)) { try { return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8"); } catch { return body; } }
  return body;
}
function splitParts(body: string, boundary: string) {
  return body.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?\\r?\\n?`)).slice(1).filter((p) => p.trim());
}
/** Collect text/plain and delivery-status parts, recursively. */
function walk(headers: Record<string, string>, body: string, out: { text: string[]; dsn: string[] }) {
  const ct = headers["content-type"] ?? "text/plain";
  const boundary = ct.match(/boundary="?([^";\s]+)"?/i)?.[1];
  if (/multipart\//i.test(ct) && boundary) {
    for (const part of splitParts(body, boundary)) {
      const [h, ...rest] = part.split(/\r?\n\r?\n/);
      walk(headerMap(h ?? ""), rest.join("\n\n"), out);
    }
  } else if (/message\/delivery-status/i.test(ct)) out.dsn.push(body);
  else if (/text\/plain/i.test(ct) || !headers["content-type"]) out.text.push(decodeBody(body, headers["content-transfer-encoding"] ?? ""));
  else if (/message\/rfc822|text\/rfc822-headers/i.test(ct)) out.text.push(body);
}

export function parseMessage(raw: string | Buffer): Parsed {
  const src = raw.toString("utf8");
  const [head, ...rest] = src.split(/\r?\n\r?\n/);
  const headers = headerMap(head ?? "");
  const out = { text: [] as string[], dsn: [] as string[] };
  walk(headers, rest.join("\n\n"), out);
  const dsn = out.dsn.join("\n");
  const failed = new Set<string>();
  for (const m of dsn.matchAll(/^(?:Final|Original)-Recipient:\s*[^;]*;\s*<?([^\s<>]+@[^\s<>]+)>?/gim)) failed.add(m[1]!.toLowerCase());
  for (const m of (headers["x-failed-recipients"] ?? "").matchAll(/[^\s<>,;]+@[^\s<>,;]+/g)) failed.add(m[0].toLowerCase());
  return {
    messageId: ids(headers["message-id"])[0] ?? null, inReplyTo: ids(headers["in-reply-to"]), references: ids(headers["references"]),
    from: addrOf(headers["from"]), fromName: (headers["from"] ?? "").replace(/<.*>/, "").replace(/"/g, "").trim(), subject: headers["subject"] ?? "",
    headers, contentType: headers["content-type"] ?? "", text: out.text.join("\n"), failedRecipients: [...failed],
    status: dsn.match(/^Status:\s*([245]\.\d+\.\d+)/im)?.[1] ?? null,
  };
}

// ------------------------------------------------------------------ classify and apply

const UNSUB = /\b(unsubscribe|remove me|take me off|opt[\s-]?out|stop (?:emailing|sending|contacting|messaging)|do not (?:email|contact|message)|don'?t (?:email|contact|message)|no longer wish to receive)\b|^\s*stop\b/im;
const AUTO_SUBJECT = /^(?:automatic reply|auto(?:matic)?[- ]?reply|out of office|autoreply|vacation)/i;

/** The new text of a reply: everything above the quoted original. */
export function freshText(text: string) {
  const cut = text.search(/^(?:On .{5,120}wrote:|-{2,}\s*Original Message|From:\s.+\r?\nSent:|>)/im);
  return (cut > 0 ? text.slice(0, cut) : text).slice(0, 2000);
}

export type InboundResult = { kind: "reply" | "auto_reply" | "bounce" | "soft_bounce" | "unsubscribe" | "unmatched" | "duplicate"; leadId?: string };

type LeadRow = { id: string; email: string | null; status: string };

export function processInbound(db: DB, m: Parsed): InboundResult {
  const mid = m.messageId ?? `<noid-${m.from}-${m.subject}@local>`;
  if (db.prepare("select 1 from growth_inbound where message_id = ?").get(mid)) return { kind: "duplicate" };
  const leadByEmail = (e: string) => db.prepare("select id, email, status from growth_leads where email = ?").get(e) as LeadRow | undefined;
  const record = (kind: string, lead?: LeadRow) =>
    db.prepare("insert into growth_inbound (message_id, kind, lead_id, from_addr, subject, at) values (?, ?, ?, ?, ?, ?)").run(mid, kind, lead?.id ?? null, m.from, m.subject.slice(0, 200), now());

  // 1. bounces (DSN or mailer-daemon): parse the failed recipient
  const isBounce = /multipart\/report/i.test(m.contentType) && /delivery-status/i.test(m.contentType) || /^(mailer-daemon|postmaster)@/i.test(m.from) || !!m.status;
  if (isBounce) {
    const sent = (e: string) => db.prepare("select 1 from growth_outbox where to_email = ? and status = 'sent'").get(e);
    const target = m.failedRecipients.find(sent) ?? m.failedRecipients[0]
      ?? [...m.text.matchAll(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g)].map((x) => x[0].toLowerCase().replace(/[.]+$/, "")).find(sent);
    const lead = target ? leadByEmail(target) : undefined;
    if (m.status?.startsWith("4")) { record("soft_bounce", lead); return { kind: "soft_bounce", leadId: lead?.id }; } // mailbox full, try later: not a hard bounce
    if (target && lead) { applyTouch(db, lead, { channel: "email", outcome: "bounced", note: `Bounce${m.status ? " " + m.status : ""}` }, null); record("bounce", lead); return { kind: "bounce", leadId: lead.id }; }
    if (target) suppress(db, target, "bounced", "imap");
    record("bounce"); return { kind: "bounce" };
  }

  // 2. who is this a reply to? message-id first, then the sender address
  let lead: LeadRow | undefined;
  for (const ref of [...m.inReplyTo, ...[...m.references].reverse()]) {
    const o = db.prepare("select lead_id from growth_outbox where message_id = ?").get(ref) as { lead_id: string | null } | undefined;
    if (o?.lead_id) { lead = db.prepare("select id, email, status from growth_leads where id = ?").get(o.lead_id) as LeadRow | undefined; if (lead) break; }
  }
  lead ??= m.from ? leadByEmail(m.from) : undefined;
  if (!lead) { record("unmatched"); return { kind: "unmatched" }; }

  // 3. auto-replies never stop a sequence
  const auto = AUTO_SUBJECT.test(m.subject) || /^(?!no\b)/i.test(m.headers["auto-submitted"] ?? "no") && !!m.headers["auto-submitted"] || /auto_reply|bulk|junk/i.test(m.headers["precedence"] ?? "") || !!m.headers["x-autoreply"];
  if (auto) { record("auto_reply", lead); return { kind: "auto_reply", leadId: lead.id }; }

  // 4. opt-outs, then ordinary replies
  const fresh = freshText(m.text);
  if (UNSUB.test(fresh) || UNSUB.test(m.subject)) {
    applyTouch(db, lead, { channel: "email", outcome: "unsubscribed", note: "Asked to stop (reply)" }, null);
    if (lead.email) suppress(db, lead.email, "unsubscribed", "imap");
    if (m.from && m.from !== lead.email) suppress(db, m.from, "unsubscribed", "imap");
    record("unsubscribe", lead); return { kind: "unsubscribe", leadId: lead.id };
  }
  applyTouch(db, lead, { channel: "email", outcome: "replied", note: fresh.trim().slice(0, 300) || m.subject }, null);
  record("reply", lead);
  return { kind: "reply", leadId: lead.id };
}

// ------------------------------------------------------------------ mailbox access (read only)

export type RawMail = { uid: number; raw: string | Buffer };
export type Mailbox = { fetchSince(lastUid: number, firstRunSince: Date): Promise<{ uidValidity: string; mails: RawMail[] }> };

/** The real mailbox through imapflow. Opened read-only; messages are fetched with BODY.PEEK and never flagged, moved or deleted. */
export function imapflowMailbox(cfg = { host: env("IMAP_HOST"), port: envInt("IMAP_PORT", 993), user: env("IMAP_USER"), pass: env("IMAP_PASS"), secure: env("IMAP_TLS", "true") !== "false" }): Mailbox {
  return {
    async fetchSince(lastUid, firstRunSince) {
      const pkg = "imapflow"; // loaded by name so the rest of the API runs without the package installed
      const { ImapFlow } = (await import(pkg)) as { ImapFlow: new (o: unknown) => any };
      const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
      await client.connect();
      const mails: RawMail[] = [];
      try {
        const lock = await client.getMailboxLock("INBOX", { readOnly: true });
        try {
          const uidValidity = String(client.mailbox.uidValidity ?? "");
          const uids: number[] = lastUid ? [] : ((await client.search({ since: firstRunSince }, { uid: true })) || []);
          const range = lastUid ? `${lastUid + 1}:*` : uids.length ? uids.join(",") : null;
          if (range) {
            for await (const msg of client.fetch(range, { source: true, uid: true }, { uid: true })) {
              if (msg.uid > lastUid) mails.push({ uid: msg.uid, raw: msg.source });
            }
          }
          return { uidValidity, mails };
        } finally { lock.release(); }
      } finally { await client.logout().catch(() => {}); }
    },
  };
}

export const imapConfigured = () => !!(env("IMAP_HOST") && env("IMAP_USER") && env("IMAP_PASS"));

const getState = (db: DB, k: string) => (db.prepare("select value from growth_state where key = ?").get(k) as { value: string } | undefined)?.value;
const setState = (db: DB, k: string, v: string) => db.prepare("insert into growth_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(k, v);

export type PollResult = { fetched: number; replies: number; bounces: number; unsubscribes: number; autoReplies: number; unmatched: number };

/** One pass over the inbox. Safe to repeat: handled messages are remembered by Message-ID. */
export async function pollInbox(db: DB, mailbox: Mailbox = imapflowMailbox()): Promise<PollResult> {
  const lastUid = Number(getState(db, "imap_last_uid") ?? 0), validity = getState(db, "imap_uidvalidity");
  const { uidValidity, mails } = await mailbox.fetchSince(validity && validity !== "" ? lastUid : 0, new Date(Date.now() - 14 * 86_400_000));
  const res: PollResult = { fetched: mails.length, replies: 0, bounces: 0, unsubscribes: 0, autoReplies: 0, unmatched: 0 };
  let top = validity === uidValidity ? lastUid : 0;
  for (const mail of mails.sort((a, b) => a.uid - b.uid)) {
    try {
      const r = processInbound(db, parseMessage(mail.raw));
      if (r.kind === "reply") res.replies++; else if (r.kind === "bounce") res.bounces++; else if (r.kind === "unsubscribe") res.unsubscribes++;
      else if (r.kind === "auto_reply") res.autoReplies++; else if (r.kind === "unmatched") res.unmatched++;
    } catch (e) { console.error("[growth-imap] could not process message", mail.uid, String(e)); }
    top = Math.max(top, mail.uid);
  }
  setState(db, "imap_uidvalidity", uidValidity);
  setState(db, "imap_last_uid", String(top));
  return res;
}

/** Scheduler job, every 15 minutes. Does nothing unless IMAP_HOST, IMAP_USER and IMAP_PASS are set. */
export function growthImapJob(db: DB, opts: { mailbox?: Mailbox } = {}) {
  return {
    name: "growth-imap",
    everyMs: 15 * 60_000,
    run: async () => {
      if (!opts.mailbox && !imapConfigured()) return;
      const r = await pollInbox(db, opts.mailbox);
      if (r.fetched) console.log("[growth-imap]", JSON.stringify(r));
    },
  };
}
