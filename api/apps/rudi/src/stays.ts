import { randomBytes } from "node:crypto";
import { badRequest, conflict, now, open, randomCode, randomId, seal, tx, type DB } from "@platform/core";
import { devicesOf, getHome, type Home } from "./homes.js";
import { runActions, type Providers } from "./devices.js";
import { handleMessage, logMessage, type Actor, type Ctx } from "./brain/engine.js";
import { tell, type Messenger } from "./channels.js";
import type { Action, Device } from "./model.js";

/**
 * Short-lets: a booking moves upcoming -> checked_in -> cleaning -> done (or no_show / cancelled).
 *  - The guest joins by sending the booking's join code (e.g. STAY-7K4Q) to Rudi on WhatsApp or Telegram.
 *  - On arrival they get a door code valid only for their stay, and can then text the unit like their own home
 *    (no alarm access; locks still ask them to confirm).
 *  - "check out" (or the check-out time passing) turns everything off, locks up, cancels the guest's code, gives the
 *    cleaner a time-limited code and tells the owner. The cleaner texts "start" and "done"; "done" marks the unit ready.
 */
export type RudiCtx = Ctx & { messenger: Messenger };

export type Booking = {
  id: string; home_id: string; guest_name: string; guest_phone: string | null; check_in: number; check_out: number; status: string;
  join_code: string; checked_in_at: number | null; checked_out_at: number | null; cleaning_started_at: number | null; ready_at: number | null;
  cleaning_alerted_at: number | null; created_at: number;
};
export type Cleaner = { id: string; owner_id: string; name: string; phone: string | null; join_code: string };

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const shortCode = (prefix: string) => `${prefix}-${[...randomBytes(4)].map((b) => ALPHA[b % ALPHA.length]).join("")}`;
const first = (name: string) => name.trim().split(/\s+/)[0];

export function when(at: number, tz = "Africa/Lagos") {
  return new Date(at).toLocaleString("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true });
}

// ---------------------------------------------------------------- setup

export function addCleaner(db: DB, ownerId: string, p: { name: string; phone?: string | null }): Cleaner {
  const id = randomId("cln");
  db.prepare("insert into cleaners (id, owner_id, name, phone, join_code, created_at) values (?, ?, ?, ?, ?, ?)").run(id, ownerId, p.name, p.phone ?? null, shortCode("CLEAN"), now());
  return db.prepare("select * from cleaners where id = ?").get(id) as Cleaner;
}
export const cleanersOf = (db: DB, ownerId: string) => db.prepare("select * from cleaners where owner_id = ? order by name").all(ownerId) as Cleaner[];

export function unitSettings(db: DB, homeId: string) {
  return (db.prepare("select cleaner_id, cleaning_hours, rules from unit_settings where home_id = ?").get(homeId) as { cleaner_id: string | null; cleaning_hours: number; rules: string } | undefined)
    ?? { cleaner_id: null, cleaning_hours: 4, rules: "{}" };
}
export function setUnitSettings(db: DB, homeId: string, p: { cleanerId?: string | null; cleaningHours?: number }) {
  const cur = unitSettings(db, homeId);
  db.prepare("insert into unit_settings (home_id, cleaner_id, cleaning_hours) values (?, ?, ?) on conflict(home_id) do update set cleaner_id = excluded.cleaner_id, cleaning_hours = excluded.cleaning_hours")
    .run(homeId, p.cleanerId === undefined ? cur.cleaner_id : p.cleanerId, p.cleaningHours ?? cur.cleaning_hours);
}

// ---------------------------------------------------------------- access codes

async function lockOf(db: DB, homeId: string) { return devicesOf(db, homeId).find((d) => d.kind === "lock"); }

export async function issueCode(db: DB, providers: Providers, home: Home, p: { bookingId?: string | null; holder: "guest" | "cleaner"; name: string; startsAt: number; endsAt: number }) {
  const active = (db.prepare("select code_sealed from access_codes where home_id = ? and revoked_at is null and ends_at > ?").all(home.id, now()) as { code_sealed: string }[]).map((r) => open(r.code_sealed));
  let code = randomCode();
  while (active.includes(code)) code = randomCode();
  const id = randomId("acc");
  db.prepare("insert into access_codes (id, home_id, booking_id, holder, holder_name, code_sealed, starts_at, ends_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, home.id, p.bookingId ?? null, p.holder, p.name, seal(code), p.startsAt, p.endsAt, now());
  const lock = await lockOf(db, home.id);
  let programmed = false;
  if (lock) {
    const prov = providers[lock.provider];
    programmed = (await prov?.setAccessCode?.(lock, { id, code, name: p.name, startsAt: p.startsAt, endsAt: p.endsAt }).catch(() => false)) ?? false;
  }
  return { id, code, programmed };
}

export async function revokeCodes(db: DB, providers: Providers, homeId: string, where: { bookingId?: string; holder?: string }) {
  const rows = db.prepare(`select id from access_codes where home_id = ? and revoked_at is null${where.bookingId ? " and booking_id = ?" : ""}${where.holder ? " and holder = ?" : ""}`)
    .all(homeId, ...(where.bookingId ? [where.bookingId] : []), ...(where.holder ? [where.holder] : [])) as { id: string }[];
  const lock = await lockOf(db, homeId);
  for (const r of rows) {
    db.prepare("update access_codes set revoked_at = ? where id = ?").run(now(), r.id);
    if (lock) await providers[lock.provider]?.removeAccessCode?.(lock, r.id).catch(() => undefined);
  }
  return rows.length;
}

const codeFor = (db: DB, bookingId: string, holder: string) => {
  const r = db.prepare("select code_sealed, ends_at from access_codes where booking_id = ? and holder = ? and revoked_at is null order by created_at desc limit 1").get(bookingId, holder) as { code_sealed: string; ends_at: number } | undefined;
  return r ? { code: open(r.code_sealed), endsAt: r.ends_at } : null;
};

// ---------------------------------------------------------------- bookings

export async function createBooking(ctx: RudiCtx, home: Home, p: { guestName: string; guestPhone?: string | null; checkIn: number; checkOut: number }) {
  if (home.kind !== "unit") throw badRequest("Bookings are for short-let units. Mark this place as a unit first.");
  if (p.checkOut <= p.checkIn) throw badRequest("Check-out must be after check-in.");
  const clash = ctx.db.prepare("select guest_name from bookings where home_id = ? and status in ('upcoming','checked_in') and check_in < ? and check_out > ?").get(home.id, p.checkOut, p.checkIn) as { guest_name: string } | undefined;
  if (clash) throw conflict(`That overlaps ${clash.guest_name}'s booking.`);
  const id = randomId("bkg");
  let join = shortCode("STAY");
  while (ctx.db.prepare("select 1 from bookings where join_code = ?").get(join)) join = shortCode("STAY");
  ctx.db.prepare("insert into bookings (id, home_id, guest_name, guest_phone, check_in, check_out, join_code, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, home.id, p.guestName, p.guestPhone ?? null, p.checkIn, p.checkOut, join, now());
  // The guest's door code works from 30 minutes before check-in to 30 minutes after check-out.
  await issueCode(ctx.db, ctx.providers, home, { bookingId: id, holder: "guest", name: p.guestName, startsAt: p.checkIn - 30 * 60_000, endsAt: p.checkOut + 30 * 60_000 });
  return getBooking(ctx.db, id)!;
}

export const getBooking = (db: DB, id: string) => db.prepare("select * from bookings where id = ?").get(id) as Booking | undefined;
export const bookingsOf = (db: DB, homeId: string) => db.prepare("select * from bookings where home_id = ? order by check_in desc limit 100").all(homeId) as Booking[];

export async function cancelBooking(ctx: RudiCtx, b: Booking) {
  if (b.status !== "upcoming") throw badRequest("Only upcoming bookings can be cancelled.");
  ctx.db.prepare("update bookings set status = 'cancelled' where id = ?").run(b.id);
  await revokeCodes(ctx.db, ctx.providers, b.home_id, { bookingId: b.id });
}

/** What the unit's devices should do at a moment in the stay. Built from what the unit actually has. */
function sceneActions(devices: Device[], scene: "welcome" | "vacant" | "cleaning"): Action[] {
  const lights = devices.filter((d) => d.kind === "light" || d.kind === "dimmer");
  if (scene === "welcome") return [
    ...lights.filter((d) => d.room === "Entry" || d.room === "Living room").map((d) => ({ deviceId: d.id, op: "on" as const })),
    ...devices.filter((d) => d.kind === "ac").map((d) => ({ deviceId: d.id, op: "set_temp" as const, value: 24 })),
    ...devices.filter((d) => d.kind === "alarm" && d.state.armed).map((d) => ({ deviceId: d.id, op: "disarm" as const })),
  ];
  if (scene === "cleaning") return lights.map((d) => ({ deviceId: d.id, op: "on" as const }));
  return [
    ...devices.filter((d) => ["light", "dimmer", "tv", "ac", "fan", "plug", "switch"].includes(d.kind) && d.state.on).map((d) => ({ deviceId: d.id, op: "off" as const })),
    ...devices.filter((d) => d.kind === "lock" && !d.state.locked).map((d) => ({ deviceId: d.id, op: "lock" as const })),
  ];
}

export async function checkIn(ctx: RudiCtx, b: Booking, at = now()) {
  const home = getHome(ctx.db, b.home_id)!;
  ctx.db.prepare("update bookings set status = 'checked_in', checked_in_at = ? where id = ?").run(at, b.id);
  await runActions(ctx.db, ctx.providers, sceneActions(devicesOf(ctx.db, home.id), "welcome"));
  await tell(ctx.db, ctx.messenger, { userId: home.ownerId }, `${b.guest_name} has checked in to ${home.name}.`, "Guest checked in");
}

export async function checkOut(ctx: RudiCtx, b: Booking, by: "guest" | "auto" | "owner", at = now()) {
  if (b.status !== "checked_in" && b.status !== "upcoming") return;
  const home = getHome(ctx.db, b.home_id)!;
  const settings = unitSettings(ctx.db, home.id);
  ctx.db.prepare("update bookings set status = 'cleaning', checked_out_at = ? where id = ?").run(at, b.id);
  await revokeCodes(ctx.db, ctx.providers, home.id, { bookingId: b.id, holder: "guest" });
  const results = await runActions(ctx.db, ctx.providers, sceneActions(devicesOf(ctx.db, home.id), "vacant"));
  const failed = results.filter((r) => !r.ok).map((r) => r.device.name);

  const cleaner = settings.cleaner_id ? (ctx.db.prepare("select * from cleaners where id = ?").get(settings.cleaner_id) as Cleaner | undefined) : undefined;
  let cleanerLine = "No cleaner is set for this unit yet, so nobody has been told.";
  if (cleaner) {
    const until = at + (settings.cleaning_hours + 2) * 3600_000;
    const c = await issueCode(ctx.db, ctx.providers, home, { bookingId: b.id, holder: "cleaner", name: cleaner.name, startsAt: at, endsAt: until });
    const sent = await tell(ctx.db, ctx.messenger, { cleanerId: cleaner.id },
      `Hi ${first(cleaner.name)}, ${home.name} is ready for cleaning. Door code ${c.code}, valid until ${when(until, home.timezone)}. Text "start" when you arrive and "done" when it's ready.`);
    cleanerLine = sent ? `${cleaner.name} has been sent a door code for cleaning.` : `I couldn't reach ${cleaner.name}. Their door code is ${c.code}.`;
  }
  const how = by === "guest" ? "checked out" : by === "auto" ? "reached check-out time" : "was checked out by you";
  await tell(ctx.db, ctx.messenger, { userId: home.ownerId },
    `${b.guest_name} ${how} at ${home.name}. ${failed.length ? `Couldn't switch off: ${failed.join(", ")}.` : "Lights and AC are off and the door is locked."} ${cleanerLine}`, "Guest checked out");
  if (by === "auto") await tell(ctx.db, ctx.messenger, { bookingId: b.id }, `Your stay at ${home.name} has ended and your door code has stopped working. Thanks for staying, ${first(b.guest_name)}.`);
}

// ---------------------------------------------------------------- conversations

const ARRIVED = /\b(im here|i am here|arrived|at the door|check ?in|checking in|checked in|outside|just got here)\b/i;
const LEAVING = /\b(check ?out|checking out|checked out|im leaving|i am leaving|leaving now|im out|we are leaving|we have left|ive left)\b/i;

export const guestActor = (b: Booking): Actor => ({ id: `guest:${b.id}`, name: b.guest_name, allow: (d) => !["alarm", "camera", "sensor"].includes(d.kind) });

export async function guestMessage(ctx: RudiCtx, b: Booking, channel: string, text: string, at = now()): Promise<string> {
  const home = getHome(ctx.db, b.home_id)!;
  const say = (reply: string) => { logMessage(ctx.db, home.id, `guest:${b.id}`, channel, "in", text); logMessage(ctx.db, home.id, "rudi", channel, "out", reply); return reply; };
  const name = first(b.guest_name);
  const plain = text.replace(/[’']/g, "");

  if (b.status === "upcoming") {
    if (at < b.check_in - 2 * 3600_000) return say(`Hi ${name}, your stay at ${home.name} starts ${when(b.check_in, home.timezone)}. I'll have your door code ready on the day.`);
    const code = codeFor(ctx.db, b.id, "guest");
    if (ARRIVED.test(plain) && at >= b.check_in - 30 * 60_000) {
      await checkIn(ctx, b, at);
      return say(`Welcome, ${name}. Your door code is ${code?.code ?? "on its way"}, valid until ${when(b.check_out, home.timezone)}. I've switched on the lights and set the AC to 24°. Text me anything, like "AC to 22" or "lights off". When you leave, text "check out".`);
    }
    return say(`Hi ${name}. Your door code for ${home.name} is ${code?.code ?? "not ready yet"}. It starts working at ${when(b.check_in - 30 * 60_000, home.timezone)}. Text "I'm here" when you arrive.`);
  }
  if (b.status === "checked_in") {
    if (LEAVING.test(plain)) {
      await checkOut(ctx, b, "guest", at);
      return say(`Thanks for staying, ${name}. I've switched everything off and locked the door behind you. Safe travels.`);
    }
    if (/\b(door code|my code|the code|wifi|wi-fi|password)\b/i.test(text) && /code/i.test(text)) {
      const code = codeFor(ctx.db, b.id, "guest");
      return say(code ? `Your door code is ${code.code}, valid until ${when(code.endsAt, home.timezone)}.` : "Your code isn't active. I've told the host.");
    }
    const turn = await handleMessage(ctx, { home, actor: guestActor(b), channel, text });
    return turn.reply;
  }
  return say(b.status === "cancelled" ? "This booking was cancelled. Please contact your host." : `Your stay at ${home.name} has ended. Thanks for staying, ${name}.`);
}

export async function cleanerMessage(ctx: RudiCtx, cleaner: Cleaner, channel: string, text: string, at = now()): Promise<string> {
  const jobs = ctx.db.prepare(`select b.* from bookings b join unit_settings s on s.home_id = b.home_id
    where s.cleaner_id = ? and b.status = 'cleaning' order by b.checked_out_at`).all(cleaner.id) as Booking[];
  if (!jobs.length) return `Hi ${first(cleaner.name)}, no unit is waiting for cleaning right now. I'll text you when one is.`;
  const named = jobs.find((j) => text.toLowerCase().includes(getHome(ctx.db, j.home_id)!.name.toLowerCase()));
  const job = named ?? jobs[0];
  const home = getHome(ctx.db, job.home_id)!;
  const others = jobs.length > 1 ? ` (${jobs.length - 1} more after this.)` : "";
  logMessage(ctx.db, home.id, `cleaner:${cleaner.id}`, channel, "in", text);
  let reply: string;

  if (/\b(done|finished|ready|all clean|clean now|completed|i have finished)\b/i.test(text)) {
    tx(ctx.db, () => ctx.db.prepare("update bookings set status = 'done', ready_at = ?, cleaning_started_at = coalesce(cleaning_started_at, ?) where id = ?").run(at, at, job.id));
    await revokeCodes(ctx.db, ctx.providers, home.id, { bookingId: job.id, holder: "cleaner" });
    await runActions(ctx.db, ctx.providers, sceneActions(devicesOf(ctx.db, home.id), "vacant"));
    await tell(ctx.db, ctx.messenger, { userId: home.ownerId }, `${home.name} is clean and ready for the next guest. ${cleaner.name} finished at ${when(at, home.timezone)}.`, "Unit ready");
    reply = `Thank you, ${first(cleaner.name)}. ${home.name} is marked ready and locked.${others}`;
  } else if (/\b(start|starting|here|arrived|im in|on my way|begin)\b/i.test(text)) {
    ctx.db.prepare("update bookings set cleaning_started_at = coalesce(cleaning_started_at, ?) where id = ?").run(at, job.id);
    await runActions(ctx.db, ctx.providers, sceneActions(devicesOf(ctx.db, home.id), "cleaning"));
    const code = codeFor(ctx.db, job.id, "cleaner");
    reply = `Lights are on in ${home.name}.${code ? ` Your door code is ${code.code}.` : ""} Text "done" when it's ready.`;
  } else {
    const code = codeFor(ctx.db, job.id, "cleaner");
    reply = `${home.name} is waiting for cleaning.${code ? ` Door code ${code.code}.` : ""} Text "start" when you arrive and "done" when it's ready.${others}`;
  }
  logMessage(ctx.db, home.id, "rudi", channel, "out", reply);
  return reply;
}

// ---------------------------------------------------------------- scheduler

/** Every minute: check-out time passed, no-shows, cleaning that's running late. */
export async function staysTick(ctx: RudiCtx, at = now()) {
  for (const b of ctx.db.prepare("select * from bookings where status = 'checked_in' and check_out <= ?").all(at) as Booking[]) await checkOut(ctx, b, "auto", at);
  for (const b of ctx.db.prepare("select * from bookings where status = 'upcoming' and check_out <= ?").all(at) as Booking[]) {
    ctx.db.prepare("update bookings set status = 'no_show' where id = ?").run(b.id);
    await revokeCodes(ctx.db, ctx.providers, b.home_id, { bookingId: b.id });
  }
  const late = ctx.db.prepare(`select b.*, coalesce(s.cleaning_hours, 4) as hours from bookings b left join unit_settings s on s.home_id = b.home_id
    where b.status = 'cleaning' and b.cleaning_alerted_at is null`).all() as (Booking & { hours: number })[];
  for (const b of late) if (b.checked_out_at! + b.hours * 3600_000 <= at) {
    const home = getHome(ctx.db, b.home_id)!;
    ctx.db.prepare("update bookings set cleaning_alerted_at = ? where id = ?").run(at, b.id);
    await tell(ctx.db, ctx.messenger, { userId: home.ownerId }, `${home.name} still isn't marked clean, ${b.hours} hours after ${b.guest_name} left.`, "Cleaning running late");
  }
}
