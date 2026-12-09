import { forbidden, notFound, now, randomId, tx, type DB } from "@platform/core";
import type { Device, DeviceState, Kind } from "./model.js";

export type Home = {
  id: string; ownerId: string; name: string; kind: "home" | "unit"; address: string | null; timezone: string;
  plan: string; monthlyCredits: number; creditsResetAt: number | null; createdAt: number;
};
type HomeRow = { id: string; owner_id: string; name: string; kind: string; address: string | null; timezone: string; plan: string; monthly_credits: number; credits_reset_at: number | null; created_at: number };
const toHome = (r: HomeRow): Home => ({
  id: r.id, ownerId: r.owner_id, name: r.name, kind: r.kind as Home["kind"], address: r.address, timezone: r.timezone,
  plan: r.plan, monthlyCredits: r.monthly_credits, creditsResetAt: r.credits_reset_at, createdAt: r.created_at,
});

export function createHome(db: DB, ownerId: string, p: { name: string; kind?: "home" | "unit"; address?: string | null; monthlyCredits?: number }): Home {
  const id = randomId("hom");
  tx(db, () => {
    db.prepare("insert into homes (id, owner_id, name, kind, address, monthly_credits, created_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(id, ownerId, p.name, p.kind ?? "home", p.address ?? null, p.monthlyCredits ?? 0, now());
    db.prepare("insert into home_members (home_id, user_id, role, created_at) values (?, ?, 'owner', ?)").run(id, ownerId, now());
  });
  return getHome(db, id)!;
}

export const getHome = (db: DB, id: string) => {
  const r = db.prepare("select * from homes where id = ?").get(id) as HomeRow | undefined;
  return r ? toHome(r) : undefined;
};

export function homesFor(db: DB, userId: string): (Home & { role: string })[] {
  const rows = db.prepare("select h.*, m.role from homes h join home_members m on m.home_id = h.id where m.user_id = ? order by h.created_at").all(userId) as (HomeRow & { role: string })[];
  return rows.map((r) => ({ ...toHome(r), role: r.role }));
}

/** The home if this user may use it. `owner` = only the owner may (settings, members, short-let setup). */
export function requireHome(db: DB, userId: string, homeId: string, level: "member" | "owner" = "member"): Home & { role: string } {
  const r = db.prepare("select h.*, m.role from homes h join home_members m on m.home_id = h.id where h.id = ? and m.user_id = ?").get(homeId, userId) as (HomeRow & { role: string }) | undefined;
  if (!r) throw notFound("No such home.");
  if (level === "owner" && r.role !== "owner") throw forbidden("Only the home's owner can do that.");
  return { ...toHome(r), role: r.role };
}

export function addRoom(db: DB, homeId: string, name: string) {
  const id = randomId("rom");
  const sort = (db.prepare("select coalesce(max(sort), 0) + 1 as n from rooms where home_id = ?").get(homeId) as { n: number }).n;
  db.prepare("insert into rooms (id, home_id, name, sort) values (?, ?, ?, ?)").run(id, homeId, name, sort);
  return id;
}
export const roomsOf = (db: DB, homeId: string) => db.prepare("select id, name, sort from rooms where home_id = ? order by sort").all(homeId) as { id: string; name: string; sort: number }[];

type DeviceRow = { id: string; home_id: string; room_id: string | null; room: string | null; name: string; kind: string; provider: string; provider_ref: string | null; aliases: string; state: string; online: number; enabled: number };
const toDevice = (r: DeviceRow): Device => ({
  id: r.id, homeId: r.home_id, roomId: r.room_id, room: r.room, name: r.name, kind: r.kind as Kind, provider: r.provider,
  providerRef: r.provider_ref, aliases: JSON.parse(r.aliases), state: JSON.parse(r.state), online: !!r.online, enabled: !!r.enabled,
});
const DEVICE_SELECT = "select d.*, r.name as room from devices d left join rooms r on r.id = d.room_id";

export const devicesOf = (db: DB, homeId: string) =>
  (db.prepare(`${DEVICE_SELECT} where d.home_id = ? order by r.sort, d.name`).all(homeId) as DeviceRow[]).map(toDevice);
export const getDevice = (db: DB, id: string) => {
  const r = db.prepare(`${DEVICE_SELECT} where d.id = ?`).get(id) as DeviceRow | undefined;
  return r ? toDevice(r) : undefined;
};

export function addDevice(db: DB, p: { homeId: string; roomId?: string | null; name: string; kind: Kind; provider: string; providerRef?: string | null; aliases?: string[]; state?: DeviceState; online?: boolean }) {
  const id = randomId("dev");
  db.prepare("insert into devices (id, home_id, room_id, name, kind, provider, provider_ref, aliases, state, online, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, p.homeId, p.roomId ?? null, p.name, p.kind, p.provider, p.providerRef ?? null, JSON.stringify(p.aliases ?? []), JSON.stringify(p.state ?? {}), p.online === false ? 0 : 1, now());
  return id;
}

export function saveState(db: DB, deviceId: string, state: DeviceState, online = true) {
  db.prepare("update devices set state = ?, online = ?, updated_at = ? where id = ?").run(JSON.stringify(state), online ? 1 : 0, now(), deviceId);
}

/**
 * Rudi's virtual home: every new account gets one, so the whole product (chat, channels, confirmations, short-let flow)
 * can be tried end to end before any hardware is installed. Same layout as the landing page demo.
 */
export function createVirtualHome(db: DB, ownerId: string, opts: { name?: string; kind?: "home" | "unit"; monthlyCredits?: number } = {}) {
  const home = createHome(db, ownerId, { name: opts.name ?? "Virtual home", kind: opts.kind ?? "home", monthlyCredits: opts.monthlyCredits ?? 0 });
  const r = (name: string) => addRoom(db, home.id, name);
  const living = r("Living room"), kitchen = r("Kitchen"), bedroom = r("Bedroom"), bath = r("Bathroom"), office = r("Office"), entry = r("Entry");
  const d = (roomId: string, name: string, kind: Kind, state: DeviceState, aliases: string[] = []) =>
    addDevice(db, { homeId: home.id, roomId, name, kind, provider: "sim", aliases, state });
  d(living, "Living room lights", "dimmer", { on: true, level: 80 }, ["lounge lights", "sitting room lights", "parlour lights"]);
  d(living, "TV", "tv", { on: false }, ["television"]);
  d(living, "Living room AC", "ac", { on: true, temp: 23 }, ["air conditioning", "aircon", "ac"]);
  d(kitchen, "Kitchen lights", "light", { on: true });
  d(kitchen, "Kettle", "plug", { on: false }, ["kettle plug"]);
  d(bedroom, "Bedroom lights", "dimmer", { on: false, level: 60 });
  d(bedroom, "Bedroom fan", "fan", { on: false }, ["fan"]);
  d(bath, "Bathroom light", "light", { on: false });
  d(office, "Office lights", "light", { on: true }, ["study lights"]);
  d(entry, "Entry light", "light", { on: true }, ["porch light", "hallway light"]);
  d(entry, "Front door", "lock", { locked: false }, ["door", "front door lock", "main door"]);
  d(entry, "Alarm", "alarm", { armed: false }, ["security alarm"]);
  return home;
}
