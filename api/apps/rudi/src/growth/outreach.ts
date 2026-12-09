import { audit, env, now, randomId, type DB } from "@platform/core";
import { dailyCap, hasRealProvider, providerFromEnv, queueDue, sendQueued, sendingEnabled, sentToday, type MailProvider } from "./mail.js";

const lagosDay = (t: number) => new Date(t + 3600_000).toISOString().slice(0, 10);

const getState = (db: DB, k: string) => (db.prepare("select value from growth_state where key = ?").get(k) as { value: string } | undefined)?.value;
const setState = (db: DB, k: string, v: string) => db.prepare("insert into growth_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(k, v);

export type OutreachResult = { ran: boolean; reason?: string; enrolled?: number; queued?: number; sent?: number; failed?: number; skipped?: number; capped?: boolean };

/**
 * The daily outreach step. Does nothing at all unless GROWTH_SENDING_ENABLED=true and a real mail provider is set.
 *  1. queue due follow-ups (day 3, day 7) of everyone already enrolled
 *  2. enrol new leads that have an email into auto-enrol sequences, only as many as today's cap has room for
 *  3. queue their day 0 and send, within GROWTH_DAILY_CAP, never to suppressed or bounced addresses
 */
export async function runDailyOutreach(db: DB, o: { provider?: MailProvider; t?: number } = {}): Promise<OutreachResult> {
  const t = o.t ?? now();
  if (!sendingEnabled()) return { ran: false, reason: "sending is not switched on" };
  const provider = o.provider ?? providerFromEnv();

  let queued = queueDue(db, t); // follow-ups first: they are already waiting
  const queuedNow = (db.prepare("select count(*) n from growth_outbox where status = 'queued' and scheduled_at <= ?").get(t) as { n: number }).n;
  const room = Math.max(0, dailyCap() - sentToday(db, t) - queuedNow);

  let enrolled = 0;
  const seqs = db.prepare("select id, auto_segments from growth_sequences where active = 1 and auto_segments is not null").all() as { id: string; auto_segments: string }[];
  for (const s of seqs) {
    if (enrolled >= room) break;
    const segs = s.auto_segments.split(",").map((x) => x.trim()).filter(Boolean);
    const all = segs.includes("*");
    const segSql = all ? "" : `and l.segment in (${segs.map(() => "?").join(",") || "''"})`;
    const leads = db.prepare(
      `select l.id from growth_leads l
        where l.status = 'new' and l.email is not null ${segSql}
          and not exists (select 1 from growth_suppressions x where x.email = l.email)
          and not exists (select 1 from growth_enrolments e where e.lead_id = l.id)
          and not exists (select 1 from growth_touches tc where tc.lead_id = l.id)
        order by case l.segment when 'hosts' then 0 when 'partners' then 1 else 2 end, l.created_at, l.rowid limit ?`,
    ).all(...(all ? [] : segs), room - enrolled) as { id: string }[];
    for (const l of leads) {
      db.prepare("insert into growth_enrolments (id, sequence_id, lead_id, started_at) values (?, ?, ?, ?) on conflict do nothing").run(randomId("enr"), s.id, l.id, t);
      enrolled++;
    }
  }
  queued += queueDue(db, t);
  const res = await sendQueued(db, provider, { t });
  audit(db, null, "growth.outreach.daily", null, { enrolled, queued, ...res });
  return { ran: true, enrolled, queued, sent: res.sent, failed: res.failed, skipped: res.skipped, capped: res.capped };
}

/**
 * A job for createScheduler. Checks hourly; acts at most once per Lagos day, on weekdays, from GROWTH_SEND_HOUR (default 9) onwards.
 * Mount: createScheduler([...others, growthOutreachJob(db), growthImapJob(db)])
 */
export function growthOutreachJob(db: DB, opts: { provider?: MailProvider } = {}) {
  return {
    name: "growth-outreach",
    everyMs: 3600_000,
    run: async () => {
      if (!sendingEnabled()) return; // nothing at all
      const t = now();
      const local = new Date(t + 3600_000);
      const dow = local.getUTCDay();
      if (dow === 0 || dow === 6) return;
      if (local.getUTCHours() < Number(env("GROWTH_SEND_HOUR", "9"))) return;
      const today = lagosDay(t);
      if (getState(db, "outreach_last_day") === today) return;
      setState(db, "outreach_last_day", today);
      await runDailyOutreach(db, { provider: opts.provider, t });
    },
  };
}
