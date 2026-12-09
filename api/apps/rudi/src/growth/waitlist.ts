import { env, now, randomId, tx, type DB } from "@platform/core";
import { parseCsv } from "./csv.js";

export const SOURCES = ["site", "cold_email", "call", "referral", "social"] as const;
export type Source = (typeof SOURCES)[number];

/** utm_source decides when it names a known channel; a lead code with no utm means someone sent them the link (cold email by default). */
export function sourceOf(utm: string | undefined, ref: string | undefined, leadHadCall = false): Source {
  const u = (utm ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if ((SOURCES as readonly string[]).includes(u)) return u as Source;
  if (["instagram", "twitter", "x", "facebook", "linkedin", "tiktok", "whatsapp", "telegram", "social"].includes(u)) return "social";
  if (ref) return leadHadCall ? "call" : "cold_email";
  return "site";
}

export type WaitlistIn = { email: string; first?: string; seg?: string; source?: string; ref?: string; signedUpAt?: number };

/** Insert or update one signup, linking it to the lead it came from (by lead code, else by email). Returns true when new. */
export function recordSignup(db: DB, s: WaitlistIn): boolean {
  const email = s.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  const t = now();
  return tx(db, () => {
    const lead = (s.ref ? db.prepare("select id from growth_leads where code = ?").get(s.ref) : undefined) as { id: string } | undefined
      ?? (db.prepare("select id from growth_leads where email = ?").get(email) as { id: string } | undefined);
    const hadCall = lead ? !!db.prepare("select 1 from growth_touches where lead_id = ? and channel = 'call'").get(lead.id) : false;
    const source = sourceOf(s.source, s.ref || (lead ? "x" : undefined), hadCall);
    const existing = db.prepare("select id from growth_waitlist where email = ?").get(email) as { id: string } | undefined;
    if (existing) {
      db.prepare("update growth_waitlist set first_name = coalesce(nullif(?, ''), first_name), seg = coalesce(?, seg), lead_id = coalesce(lead_id, ?), imported_at = ? where id = ?")
        .run(s.first ?? "", s.seg ?? null, lead?.id ?? null, t, existing.id);
      return false;
    }
    db.prepare("insert into growth_waitlist (id, email, first_name, seg, source, ref, lead_id, signed_up_at, imported_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(randomId("wl"), email, s.first ?? null, s.seg ?? null, source, s.ref || null, lead?.id ?? null, s.signedUpAt ?? t, t);
    if (lead) db.prepare("update growth_leads set status = 'waitlisted', updated_at = ? where id = ? and status in ('new','contacted','replied','interested')").run(t, lead.id);
    return true;
  });
}

/** Parse the landing site's CSV export (createdAt,email,seg,first,country,referrer,updatedAt,ref,source). */
export function importWaitlistCsv(db: DB, csv: string): { rows: number; added: number } {
  const rows = parseCsv(csv);
  let added = 0;
  for (const r of rows) {
    const at = r.createdat ? Date.parse(r.createdat) : NaN;
    if (recordSignup(db, { email: r.email ?? "", first: r.first, seg: r.seg, source: r.source, ref: r.ref, signedUpAt: Number.isFinite(at) ? at : undefined })) added++;
  }
  return { rows: rows.length, added };
}

/** Pull the export from the landing site. Needs WAITLIST_EXPORT_URL and WAITLIST_ADMIN_KEY; the key is never logged or returned. */
export async function pullWaitlist(db: DB, fetchImpl: typeof fetch = fetch): Promise<{ rows: number; added: number }> {
  const url = env("WAITLIST_EXPORT_URL"), key = env("WAITLIST_ADMIN_KEY");
  if (!url || !key) throw new Error("WAITLIST_EXPORT_URL and WAITLIST_ADMIN_KEY must be set");
  const r = await fetchImpl(url, { headers: { authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error(`waitlist export answered ${r.status}`);
  return importWaitlistCsv(db, await r.text());
}
