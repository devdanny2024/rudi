import type { Hono } from "hono";
import { z } from "zod";
import { audit, authMiddleware, badRequest, body, conflict, env, getUser, hit, now, notFound, open, query, randomId, tooMany, type AppEnv } from "@platform/core";
import { addRoom, createHome, createVirtualHome, devicesOf, getDevice, getHome, homesFor, requireHome, roomsOf } from "./homes.js";
import { runActions, type TuyaProvider } from "./devices.js";
import { cap, describeAction, describeState, needsConfirmation, OPS, pastTense, validateAction, type Device } from "./model.js";
import { handleMessage } from "./brain/engine.js";
import { creditBalance, grant } from "./credits.js";
import { createLinkCode } from "./inbound.js";
import type { HubManager } from "./hub.js";
import {
  addCleaner, bookingsOf, cancelBooking, checkIn, checkOut, cleanerMessage, cleanersOf, createBooking, getBooking, guestMessage,
  setUnitSettings, unitSettings, type Cleaner, type RudiCtx,
} from "./stays.js";

export type RouteDeps = RudiCtx & { hub: HubManager; tuya?: TuyaProvider };

const deviceView = (d: Device) => ({
  id: d.id, name: d.name, kind: d.kind, room: d.room, roomId: d.roomId, provider: d.provider, aliases: d.aliases,
  state: d.state, online: d.online, enabled: d.enabled, summary: describeState(d), secure: needsConfirmation(d.kind),
});
const homeName = z.string().trim().min(2).max(60);

export function registerRoutes(app: Hono<AppEnv>, deps: RouteDeps) {
  const { db } = deps;
  const { required, role } = authMiddleware(db);
  const uid = (c: { get: (k: "user") => { id: string } }) => c.get("user").id;
  const chatLimit = (userId: string) => { const r = hit(`chat:${userId}`, 30, 60_000); if (!r.ok) throw tooMany(r.retryAfter); };

  // ---------------------------------------------------------------- account overview
  app.get("/me/overview", required, (c) => {
    const user = c.get("user");
    const homes = homesFor(db, user.id).map((h) => {
      const ds = devicesOf(db, h.id);
      return { ...h, devices: ds.length, online: ds.filter((d) => d.online).length, hub: deps.hub.status(h.id) };
    });
    const channels = db.prepare("select channel, display, created_at from channel_links where user_id = ?").all(user.id);
    return c.json({ user, homes, credits: creditBalance(db, user.id), channels });
  });

  app.get("/me/notifications", required, (c) => c.json({
    notifications: db.prepare("select id, kind, title, body, read_at, created_at from notifications where user_id = ? order by created_at desc limit 50").all(uid(c)),
  }));

  app.get("/me/credits", required, (c) => {
    const owned = homesFor(db, uid(c)).filter((h) => h.role === "owner");
    const since = now() - 30 * 86_400_000;
    const usage = db.prepare(`select engine, count(*) as turns, sum(credits) as credits from usage where at > ? and home_id in (${owned.map(() => "?").join(",") || "''"}) group by engine`).all(since, ...owned.map((h) => h.id));
    return c.json({ balance: creditBalance(db, uid(c)), monthly: owned.reduce((s, h) => s + h.monthlyCredits, 0), last30Days: usage });
  });

  // ---------------------------------------------------------------- homes and devices
  app.get("/homes", required, (c) => c.json({ homes: homesFor(db, uid(c)) }));

  app.post("/homes", required, async (c) => {
    const p = await body(c, z.object({ name: homeName, kind: z.enum(["home", "unit"]).default("home"), address: z.string().trim().max(200).optional(), virtual: z.boolean().default(false) }));
    if (homesFor(db, uid(c)).length >= 50) throw badRequest("That's a lot of places. Contact us to add more.");
    const home = p.virtual ? createVirtualHome(db, uid(c), { name: p.name, kind: p.kind }) : createHome(db, uid(c), p);
    if (p.address) db.prepare("update homes set address = ? where id = ?").run(p.address, home.id);
    return c.json({ home: getHome(db, home.id) }, 201);
  });

  app.get("/homes/:id", required, (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"));
    const tuya = db.prepare("select 1 from tuya_links where home_id = ?").get(home.id);
    return c.json({ home, rooms: roomsOf(db, home.id), devices: devicesOf(db, home.id).map(deviceView), hub: deps.hub.status(home.id), tuya: { available: !!deps.tuya, linked: !!tuya } });
  });

  app.patch("/homes/:id", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const p = await body(c, z.object({ name: homeName.optional(), address: z.string().trim().max(200).nullable().optional(), kind: z.enum(["home", "unit"]).optional() }));
    db.prepare("update homes set name = coalesce(?, name), address = coalesce(?, address), kind = coalesce(?, kind) where id = ?").run(p.name ?? null, p.address ?? null, p.kind ?? null, home.id);
    return c.json({ home: getHome(db, home.id) });
  });

  app.post("/homes/:id/rooms", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(40) }));
    return c.json({ id: addRoom(db, home.id, p.name) }, 201);
  });

  /** Tap control from the console. Locks, gates and alarms need `confirm: true` (the console asks first). */
  app.post("/homes/:id/devices/:deviceId/action", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"));
    const d = getDevice(db, c.req.param("deviceId"));
    if (!d || d.homeId !== home.id) throw notFound("No such device.");
    const p = await body(c, z.object({ op: z.enum(OPS), value: z.number().int().optional(), confirm: z.boolean().default(false) }));
    const action = { deviceId: d.id, op: p.op, ...(p.value !== undefined ? { value: p.value } : {}) };
    const err = validateAction(d, action);
    if (err) throw badRequest(err);
    if (needsConfirmation(d.kind) && !p.confirm) throw conflict(`${cap(describeAction(d, action))}?`, "needs_confirmation");
    const [r] = await runActions(db, deps.providers, [action]);
    db.prepare("insert into messages (home_id, actor, channel, direction, text, at) values (?, ?, 'console', 'in', ?, ?)").run(home.id, uid(c), `[tap] ${describeAction(d, action)}`, now());
    if (needsConfirmation(d.kind)) audit(db, uid(c), "rudi.secure_action", d.id, { op: p.op, ok: r.ok });
    if (!r.ok) return c.json({ ok: false, error: r.error, device: deviceView(getDevice(db, d.id)!) }, 502);
    return c.json({ ok: true, message: `${pastTense(d, action)}.`, device: deviceView(getDevice(db, d.id)!) });
  });

  app.patch("/homes/:id/devices/:deviceId", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const d = getDevice(db, c.req.param("deviceId"));
    if (!d || d.homeId !== home.id) throw notFound("No such device.");
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(80).optional(), roomId: z.string().nullable().optional(), aliases: z.array(z.string().trim().min(1).max(40)).max(10).optional(), enabled: z.boolean().optional() }));
    if (p.roomId && !roomsOf(db, home.id).some((r) => r.id === p.roomId)) throw badRequest("No such room.");
    db.prepare("update devices set name = coalesce(?, name), room_id = ?, aliases = coalesce(?, aliases), enabled = coalesce(?, enabled), updated_at = ? where id = ?")
      .run(p.name ?? null, p.roomId === undefined ? d.roomId : p.roomId, p.aliases ? JSON.stringify(p.aliases) : null, p.enabled === undefined ? null : p.enabled ? 1 : 0, now(), d.id);
    return c.json({ device: deviceView(getDevice(db, d.id)!) });
  });

  // ---------------------------------------------------------------- chat (the console's Rudi thread)
  app.post("/homes/:id/chat", required, async (c) => {
    const user = c.get("user");
    chatLimit(user.id);
    const home = requireHome(db, user.id, c.req.param("id"));
    const p = await body(c, z.object({ text: z.string().trim().min(1).max(1000) }));
    const turn = await handleMessage(deps, { home, actor: { id: user.id, name: user.name }, channel: "web", text: p.text });
    return c.json({ reply: turn.reply, engine: turn.engine, pending: turn.pending ?? null, changed: turn.results.filter((r) => r.ok).map((r) => r.device.id), devices: devicesOf(db, home.id).map(deviceView), credits: creditBalance(db, home.ownerId) });
  });

  app.get("/homes/:id/messages", required, (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"));
    const q = query(c, z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() }));
    const rows = db.prepare(`select id, actor, channel, direction, text, at from messages where home_id = ? ${q.before ? "and id < ?" : ""} order by id desc limit ?`)
      .all(home.id, ...(q.before ? [q.before] : []), q.limit);
    return c.json({ messages: rows.reverse() });
  });

  // ---------------------------------------------------------------- Rudi Local hub and Tuya
  app.post("/homes/:id/hub/token", required, (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    audit(db, uid(c), "rudi.hub_token", home.id);
    return c.json({ token: deps.hub.issueToken(home.id), connectUrl: `${env("PUBLIC_WS_URL", "wss://<this-api>")}/hub/connect`, note: "Shown once. Put it in the hub's .env as RUDI_HUB_TOKEN." });
  });
  app.get("/homes/:id/hub", required, (c) => c.json(deps.hub.status(requireHome(db, uid(c), c.req.param("id")).id)));

  app.post("/homes/:id/tuya/link", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    if (!deps.tuya) throw badRequest("Tuya isn't set up on this server yet.", "not_configured");
    const p = await body(c, z.object({ tuyaUid: z.string().trim().min(4).max(64) }));
    const r = await deps.tuya.importDevices(db, home.id, p.tuyaUid);
    db.prepare("insert into tuya_links (home_id, tuya_uid, created_at) values (?, ?, ?) on conflict(home_id) do update set tuya_uid = excluded.tuya_uid").run(home.id, p.tuyaUid, now());
    return c.json(r);
  });
  app.post("/homes/:id/tuya/sync", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const link = db.prepare("select tuya_uid from tuya_links where home_id = ?").get(home.id) as { tuya_uid: string } | undefined;
    if (!deps.tuya || !link) throw badRequest("Link a Smart Life account first.", "not_linked");
    return c.json(await deps.tuya.importDevices(db, home.id, link.tuya_uid));
  });

  // ---------------------------------------------------------------- connections (WhatsApp, Telegram)
  app.get("/channels/info", (c) => c.json({
    telegram: { enabled: !!env("TELEGRAM_BOT_TOKEN"), username: env("TELEGRAM_BOT_USERNAME") || null },
    whatsapp: { enabled: !!env("WHATSAPP_TOKEN"), number: env("WHATSAPP_DISPLAY_NUMBER") || null },
  }));
  app.post("/me/link-code", required, (c) => {
    const r = hit(`linkcode:${uid(c)}`, 10, 3600_000);
    if (!r.ok) throw tooMany(r.retryAfter);
    return c.json(createLinkCode(db, uid(c)));
  });
  app.get("/me/connections", required, (c) => c.json({ connections: db.prepare("select id, channel, display, created_at from channel_links where user_id = ? order by created_at").all(uid(c)) }));
  app.delete("/me/connections/:id", required, (c) => {
    const r = db.prepare("delete from channel_links where id = ? and user_id = ?").run(c.req.param("id"), uid(c));
    if (!r.changes) throw notFound("No such connection.");
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- setup requests (onboarding)
  app.post("/setup-requests", required, async (c) => {
    const p = await body(c, z.object({
      offer: z.enum(["connect", "starter", "properties"]), protocol: z.string().trim().min(1).max(200),
      address: z.string().trim().max(200).optional(), units: z.number().int().min(1).max(500).optional(), notes: z.string().trim().max(2000).optional(),
    }));
    const id = randomId("srq");
    db.prepare("insert into setup_requests (id, user_id, offer, protocol, address, units, notes, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, uid(c), p.offer, p.protocol, p.address ?? null, p.units ?? null, p.notes ?? null, now(), now());
    return c.json({ id, status: "new" }, 201);
  });
  app.get("/setup-requests", required, (c) => c.json({ requests: db.prepare("select * from setup_requests where user_id = ? order by created_at desc").all(uid(c)) }));

  // ---------------------------------------------------------------- short-lets
  app.get("/cleaners", required, (c) => c.json({ cleaners: cleanersOf(db, uid(c)) }));
  app.post("/cleaners", required, async (c) => {
    const p = await body(c, z.object({ name: z.string().trim().min(2).max(60), phone: z.string().trim().regex(/^\+?[0-9 ]{10,16}$/, "enter a valid phone number").optional() }));
    return c.json({ cleaner: addCleaner(db, uid(c), p) }, 201);
  });
  app.delete("/cleaners/:id", required, (c) => {
    const r = db.prepare("delete from cleaners where id = ? and owner_id = ?").run(c.req.param("id"), uid(c));
    if (!r.changes) throw notFound("No such cleaner.");
    return c.json({ ok: true });
  });

  const bookingView = (b: ReturnType<typeof bookingsOf>[number], withCodes: boolean) => {
    const codes = withCodes ? (db.prepare("select holder, holder_name, code_sealed, starts_at, ends_at, revoked_at from access_codes where booking_id = ? order by created_at").all(b.id) as { holder: string; holder_name: string; code_sealed: string; starts_at: number; ends_at: number; revoked_at: number | null }[])
      .map(({ code_sealed, ...r }) => ({ ...r, code: open(code_sealed), active: !r.revoked_at && r.ends_at > now() })) : undefined;
    const bot = env("TELEGRAM_BOT_USERNAME"), wa = env("WHATSAPP_DISPLAY_NUMBER").replace(/\D/g, "");
    return {
      ...b, codes,
      joinLinks: { telegram: bot ? `https://t.me/${bot}?start=${b.join_code}` : null, whatsapp: wa ? `https://wa.me/${wa}?text=${b.join_code}` : null },
    };
  };

  /** All of an owner's units with what's happening in each right now (the console's board). */
  app.get("/properties", required, (c) => {
    const units = homesFor(db, uid(c)).filter((h) => h.kind === "unit" && h.role === "owner");
    return c.json({
      units: units.map((h) => {
        const current = db.prepare("select * from bookings where home_id = ? and status in ('checked_in','cleaning') order by check_in desc limit 1").get(h.id) as ReturnType<typeof bookingsOf>[number] | undefined;
        const next = db.prepare("select * from bookings where home_id = ? and status = 'upcoming' order by check_in limit 1").get(h.id) as ReturnType<typeof bookingsOf>[number] | undefined;
        const s = unitSettings(db, h.id);
        const cleaner = s.cleaner_id ? (db.prepare("select id, name from cleaners where id = ?").get(s.cleaner_id) as Pick<Cleaner, "id" | "name">) : null;
        return { id: h.id, name: h.name, address: h.address, state: current?.status === "checked_in" ? "occupied" : current?.status === "cleaning" ? "cleaning" : "ready", current: current ? bookingView(current, false) : null, next: next ? bookingView(next, false) : null, cleaner, cleaningHours: s.cleaning_hours };
      }),
    });
  });

  app.get("/homes/:id/stay", required, (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const s = unitSettings(db, home.id);
    return c.json({ settings: { cleanerId: s.cleaner_id, cleaningHours: s.cleaning_hours }, bookings: bookingsOf(db, home.id).map((b) => bookingView(b, true)) });
  });
  app.patch("/homes/:id/stay", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const p = await body(c, z.object({ cleanerId: z.string().nullable().optional(), cleaningHours: z.number().int().min(1).max(24).optional() }));
    if (p.cleanerId && !cleanersOf(db, uid(c)).some((x) => x.id === p.cleanerId)) throw badRequest("No such cleaner.");
    setUnitSettings(db, home.id, p);
    return c.json({ ok: true });
  });

  app.post("/homes/:id/bookings", required, async (c) => {
    const home = requireHome(db, uid(c), c.req.param("id"), "owner");
    const p = await body(c, z.object({ guestName: z.string().trim().min(2).max(80), guestPhone: z.string().trim().max(20).optional(), checkIn: z.number().int(), checkOut: z.number().int() }));
    const b = await createBooking(deps, home, p);
    return c.json({ booking: bookingView(b, true) }, 201);
  });

  const ownedBooking = (userId: string, id: string) => {
    const b = getBooking(db, id);
    if (!b) throw notFound("No such booking.");
    requireHome(db, userId, b.home_id, "owner");
    return b;
  };
  app.post("/bookings/:id/cancel", required, async (c) => { await cancelBooking(deps, ownedBooking(uid(c), c.req.param("id"))); return c.json({ ok: true }); });
  app.post("/bookings/:id/check-in", required, async (c) => {
    const b = ownedBooking(uid(c), c.req.param("id"));
    if (b.status !== "upcoming") throw badRequest("This booking isn't waiting for check-in.");
    await checkIn(deps, b);
    return c.json({ booking: bookingView(getBooking(db, b.id)!, true) });
  });
  app.post("/bookings/:id/check-out", required, async (c) => {
    const b = ownedBooking(uid(c), c.req.param("id"));
    if (b.status !== "checked_in") throw badRequest("The guest isn't checked in.");
    await checkOut(deps, b, "owner");
    return c.json({ booking: bookingView(getBooking(db, b.id)!, true) });
  });
  /** Try the guest and cleaner side from the console, exactly as if they had texted Rudi. */
  app.post("/bookings/:id/simulate", required, async (c) => {
    const b = ownedBooking(uid(c), c.req.param("id"));
    chatLimit(uid(c));
    const p = await body(c, z.object({ as: z.enum(["guest", "cleaner"]), text: z.string().trim().min(1).max(500) }));
    if (p.as === "guest") return c.json({ reply: await guestMessage(deps, b, "console-sim", p.text), booking: bookingView(getBooking(db, b.id)!, true) });
    const s = unitSettings(db, b.home_id);
    const cleaner = s.cleaner_id ? (db.prepare("select * from cleaners where id = ?").get(s.cleaner_id) as Cleaner | undefined) : undefined;
    if (!cleaner) throw badRequest("Set a cleaner for this unit first.");
    return c.json({ reply: await cleanerMessage(deps, cleaner, "console-sim", p.text), booking: bookingView(getBooking(db, b.id)!, true) });
  });

  // ---------------------------------------------------------------- staff
  const staff = role("admin", "staff");
  app.get("/admin/rudi/stats", staff, (c) => {
    const day = now() - 86_400_000;
    const one = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    return c.json({
      users: one("select count(*) as n from users"), homes: one("select count(*) as n from homes"), units: one("select count(*) as n from homes where kind = 'unit'"),
      devices: one("select count(*) as n from devices where provider != 'sim'"), hubsSeenToday: one("select count(*) as n from hubs where last_seen_at > ?", day),
      messagesToday: one("select count(*) as n from messages where direction = 'in' and at > ?", day),
      aiTurnsToday: one("select count(*) as n from usage where engine = 'claude' and at > ?", day),
      aiCostUsdToday: one("select coalesce(sum(cost_usd_micros), 0) as n from usage where at > ?", day) / 1e6,
      openSetupRequests: one("select count(*) as n from setup_requests where status in ('new','contacted','scheduled')"),
    });
  });
  app.get("/admin/setup-requests", staff, (c) => c.json({
    requests: db.prepare("select r.*, u.email, u.name, u.phone from setup_requests r join users u on u.id = r.user_id order by r.created_at desc limit 200").all(),
  }));
  app.patch("/admin/setup-requests/:id", staff, async (c) => {
    const p = await body(c, z.object({ status: z.enum(["new", "contacted", "scheduled", "installed", "closed"]), staffNote: z.string().trim().max(2000).optional() }));
    const r = db.prepare("update setup_requests set status = ?, staff_note = coalesce(?, staff_note), updated_at = ? where id = ?").run(p.status, p.staffNote ?? null, now(), c.req.param("id"));
    if (!r.changes) throw notFound("No such request.");
    audit(db, uid(c), "rudi.setup_request", c.req.param("id"), p);
    return c.json({ ok: true });
  });
  app.post("/admin/users/:id/credits", role("admin"), async (c) => {
    const p = await body(c, z.object({ credits: z.number().int().min(1).max(100_000), reason: z.string().trim().max(200).optional() }));
    if (!getUser(db, c.req.param("id"))) throw notFound("No such user.");
    grant(db, c.req.param("id"), p.credits, randomId("grant"), "grant");
    audit(db, uid(c), "rudi.grant_credits", c.req.param("id"), p);
    return c.json({ balance: creditBalance(db, c.req.param("id")) });
  });
  app.patch("/admin/homes/:id/plan", role("admin"), async (c) => {
    const p = await body(c, z.object({ plan: z.string().trim().min(2).max(40), monthlyCredits: z.number().int().min(0).max(1_000_000) }));
    const r = db.prepare("update homes set plan = ?, monthly_credits = ? where id = ?").run(p.plan, p.monthlyCredits, c.req.param("id"));
    if (!r.changes) throw notFound("No such home.");
    audit(db, uid(c), "rudi.plan", c.req.param("id"), p);
    return c.json({ home: getHome(db, c.req.param("id")) });
  });
}
