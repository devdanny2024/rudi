import { randomBytes } from "node:crypto";
import { getUser, now, randomId, sha256, type DB } from "@platform/core";
import { getHome, homesFor } from "./homes.js";
import { handleMessage } from "./brain/engine.js";
import { findLink, type Link } from "./channels.js";
import { cleanerMessage, getBooking, guestMessage, type Cleaner, type RudiCtx } from "./stays.js";

/**
 * Everything that arrives on WhatsApp or Telegram comes through here. A chat is linked to exactly one of:
 *   a Rudi account (by sending the RUDI-XXX-XXX code from the console's Connections page),
 *   a short-let guest (by sending their booking's STAY-XXXX code), or
 *   a cleaner (CLEAN-XXXX code, or on WhatsApp automatically from the phone number the owner entered).
 * Unlinked chats never reach any device.
 */
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LINK_MS = 15 * 60_000;

export function createLinkCode(db: DB, userId: string) {
  const pick = () => [...randomBytes(3)].map((b) => ALPHA[b % ALPHA.length]).join("");
  const code = `RUDI-${pick()}-${pick()}`;
  db.prepare("update link_codes set used_at = ? where user_id = ? and used_at is null").run(now(), userId);
  db.prepare("insert into link_codes (code_hash, user_id, expires_at, created_at) values (?, ?, ?, ?)").run(sha256(code), userId, now() + LINK_MS, now());
  return { code, expiresAt: now() + LINK_MS };
}

function upsertLink(db: DB, channel: string, externalId: string, display: string | null, who: { userId?: string; bookingId?: string; cleanerId?: string; homeId?: string | null }) {
  db.prepare(`insert into channel_links (id, channel, external_id, display, user_id, booking_id, cleaner_id, home_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(channel, external_id) do update set display = excluded.display, user_id = excluded.user_id, booking_id = excluded.booking_id, cleaner_id = excluded.cleaner_id, home_id = excluded.home_id`)
    .run(randomId("lnk"), channel, externalId, display, who.userId ?? null, who.bookingId ?? null, who.cleanerId ?? null, who.homeId ?? null, now());
}

const INTRO = "Hi, I'm Rudi. To connect this chat to your home, open the Rudi console, go to Connections and send me the code shown there. Staying at a Rudi apartment? Send the STAY code from your booking.";

export async function inbound(ctx: RudiCtx, channel: "telegram" | "whatsapp", externalId: string, display: string | null, rawText: string): Promise<string> {
  const { db } = ctx;
  const text = rawText.trim().replace(/^\/start\s*/i, "").trim() || rawText.trim();
  const upper = text.toUpperCase();

  // Codes work whether or not the chat is already linked (switching who this chat belongs to).
  const linkCode = upper.match(/\bRUDI-[A-Z0-9]{3}-[A-Z0-9]{3}\b/)?.[0];
  if (linkCode) {
    const row = db.prepare("select user_id, expires_at, used_at from link_codes where code_hash = ?").get(sha256(linkCode)) as { user_id: string; expires_at: number; used_at: number | null } | undefined;
    if (!row || row.used_at || row.expires_at < now()) return "That code has expired or was already used. Get a new one from Connections in the Rudi console.";
    db.prepare("update link_codes set used_at = ? where code_hash = ?").run(now(), sha256(linkCode));
    const homes = homesFor(db, row.user_id);
    upsertLink(db, channel, externalId, display, { userId: row.user_id, homeId: homes[0]?.id ?? null });
    const user = getUser(db, row.user_id)!;
    return `Connected, ${user.name.split(" ")[0]}. You can now text ${homes[0]?.name ?? "your home"} here. Try "status" or "kitchen lights off".${homes.length > 1 ? ` You have ${homes.length} places; text "homes" to switch.` : ""}`;
  }
  const stay = upper.match(/\bSTAY-[A-Z0-9]{4}\b/)?.[0];
  if (stay) {
    const b = db.prepare("select id from bookings where join_code = ?").get(stay) as { id: string } | undefined;
    if (!b) return "I don't recognise that booking code. Check it with your host.";
    upsertLink(db, channel, externalId, display, { bookingId: b.id });
    return guestMessage(ctx, getBooking(db, b.id)!, channel, "hello");
  }
  const clean = upper.match(/\bCLEAN-[A-Z0-9]{4}\b/)?.[0];
  if (clean) {
    const c = db.prepare("select * from cleaners where join_code = ?").get(clean) as Cleaner | undefined;
    if (!c) return "I don't recognise that cleaner code. Check it with the host.";
    upsertLink(db, channel, externalId, display, { cleanerId: c.id });
    return `Hi ${c.name.split(" ")[0]}, you're connected. I'll text you when a unit is ready for cleaning, with its door code.`;
  }

  let link: Link | undefined = findLink(db, channel, externalId);
  if (!link && channel === "whatsapp") {
    const c = (db.prepare("select * from cleaners where phone is not null").all() as Cleaner[]).find((x) => x.phone!.replace(/\D/g, "").endsWith(externalId.replace(/\D/g, "").slice(-10)));
    if (c) { upsertLink(db, channel, externalId, display, { cleanerId: c.id }); link = findLink(db, channel, externalId); }
  }
  if (!link) return INTRO;

  if (link.booking_id) {
    const b = getBooking(db, link.booking_id);
    return b ? guestMessage(ctx, b, channel, text) : INTRO;
  }
  if (link.cleaner_id) {
    const c = db.prepare("select * from cleaners where id = ?").get(link.cleaner_id) as Cleaner | undefined;
    return c ? cleanerMessage(ctx, c, channel, text) : INTRO;
  }

  const user = getUser(db, link.user_id!);
  if (!user || user.status !== "active") return INTRO;
  if (/^(disconnect|unlink|stop rudi)$/i.test(text)) {
    db.prepare("delete from channel_links where id = ?").run(link.id);
    return "Disconnected. This chat can't control your home any more.";
  }
  const homes = homesFor(db, user.id);
  if (!homes.length) return "You don't have a home set up yet. Open the Rudi console to add one.";
  if (/^(homes|places|switch)$/i.test(text)) return `Your places: ${homes.map((h, i) => `${i + 1}. ${h.name}`).join(", ")}. Text "use" and the name or number.`;
  const use = text.match(/^use\s+(.+)$/i)?.[1];
  if (use) {
    const h = homes[Number(use) - 1] ?? homes.find((x) => x.name.toLowerCase().includes(use.toLowerCase()));
    if (!h) return `I can't find "${use}". Text "homes" to see your places.`;
    db.prepare("update channel_links set home_id = ? where id = ?").run(h.id, link.id);
    return `Now texting ${h.name}.`;
  }
  const home = homes.find((h) => h.id === link!.home_id) ?? homes[0];
  const turn = await handleMessage(ctx, { home: getHome(db, home.id)!, actor: { id: user.id, name: user.name }, channel, text });
  return turn.reply;
}
