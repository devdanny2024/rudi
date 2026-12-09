import { now, randomId, tx, type DB } from "@platform/core";
import { suppress } from "./mail.js";

const STOPS = new Set(["replied", "interested", "not_interested", "bounced", "unsubscribed"]);
const NEXT: Record<string, string> = { sent: "contacted", no_answer: "contacted", replied: "replied", interested: "interested", not_interested: "not_interested" };

export type TouchIn = { channel: string; outcome: string; note?: string; nextFollowUp?: number | null; at?: number };
type LeadLite = { id: string; email: string | null; status: string };

/** Log one touch and move the lead on. Shared by the admin API and the IMAP watcher. Returns the touch id. */
export function applyTouch(db: DB, lead: LeadLite, input: TouchIn, byUser: string | null): string {
  const tid = randomId("tch");
  tx(db, () => {
    db.prepare("insert into growth_touches (id, lead_id, channel, by_user, outcome, note, next_follow_up, at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(tid, lead.id, input.channel, byUser, input.outcome, input.note ?? null, input.nextFollowUp ?? null, input.at ?? now());
    const cur = lead.status;
    if (input.outcome === "bounced" && lead.email) suppress(db, lead.email, "bounced", "touch");
    else if (input.outcome === "unsubscribed" && lead.email) suppress(db, lead.email, "unsubscribed", "touch");
    else if (input.outcome === "unsubscribed" || input.outcome === "bounced") db.prepare("update growth_leads set status = ?, updated_at = ? where id = ?").run(input.outcome, now(), lead.id);
    else if (NEXT[input.outcome] && !["customer", "waitlisted"].includes(cur)) {
      // never move a lead backwards (interested -> contacted)
      const order = ["new", "contacted", "replied", "interested"];
      const to = NEXT[input.outcome]!;
      if (to === "not_interested" || order.indexOf(to) > order.indexOf(cur) || !order.includes(cur)) db.prepare("update growth_leads set status = ?, updated_at = ? where id = ?").run(to, now(), lead.id);
    }
    if (STOPS.has(input.outcome)) db.prepare("update growth_enrolments set status = 'stopped' where lead_id = ? and status = 'active'").run(lead.id);
    if (input.outcome === "not_interested") db.prepare("update growth_outbox set status = 'cancelled' where lead_id = ? and status = 'queued'").run(lead.id);
  });
  return tid;
}
