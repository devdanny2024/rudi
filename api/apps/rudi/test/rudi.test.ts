import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { hmac } from "@platform/core";
import { client, testDb } from "@platform/core/testing";
import { buildRudi } from "../src/app.js";
import { rudiMigrations } from "../src/migrations.js";
import { growthMigrations } from "../src/growth/index.js";
import { MemoryMessenger, TelegramClient, WhatsAppClient } from "../src/channels.js";
import { TuyaProvider } from "../src/devices.js";
import { staysTick, getBooking } from "../src/stays.js";
import { creditBalance } from "../src/credits.js";
import type { Llm, LlmMessage } from "../src/brain/claude.js";
// @ts-expect-error plain JS agent
import { startHub } from "../hub/rudi-hub.mjs";

const WA_SECRET = "wa-app-secret";
function setup(o: { llm?: Llm } = {}) {
  const db = testDb([...rudiMigrations, ...growthMigrations]);
  const messenger = new MemoryMessenger();
  const telegram = new TelegramClient({ token: "test", fetch: (async () => new Response("{}")) as typeof fetch });
  const whatsapp = new WhatsAppClient({ token: "t", phoneNumberId: "123", appSecret: WA_SECRET, verifyToken: "verify-me" });
  const r = buildRudi({ db, llm: o.llm, telegram, telegramSecret: "tg-secret", whatsapp, messenger, hubTimeoutMs: 3000 });
  return { ...r, db, messenger, api: client(r.app) };
}

async function signup(api: ReturnType<typeof client>, email = "ada@example.com", name = "Ada Obi") {
  const r = await api.post("/auth/signup", { email, password: "a-strong-pass", name });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const token = r.data.token as string;
  const ov = await api.get("/me/overview", token);
  return { token, userId: ov.data.user.id as string, home: ov.data.homes[0], overview: ov.data };
}
const dev = (devices: any[], name: string) => devices.find((d) => d.name === name);

async function telegramSay(api: ReturnType<typeof client>, chatId: number, text: string, updateId: number) {
  return api.post("/channels/telegram", { update_id: updateId, message: { message_id: updateId, chat: { id: chatId, type: "private" }, from: { first_name: "T" }, text } }, undefined, { "x-telegram-bot-api-secret-token": "tg-secret" });
}
let waId = 0;
async function whatsappPost(app: ReturnType<typeof setup>["app"], from: string, text: string) {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name: "WA user" } }], messages: [{ id: `wamid.${++waId}`, from, type: "text", text: { body: text } }] } }] }] });
  return app.request("/channels/whatsapp", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${hmac(WA_SECRET, raw)}` }, body: raw });
}

test("signup gives a virtual home, welcome credits, and the rule engine controls it", async () => {
  const { api } = setup();
  const { token, home, overview } = await signup(api);
  assert.equal(overview.homes.length, 1);
  assert.equal(overview.credits, 50);
  assert.equal(home.devices, 12);

  let r = await api.post(`/homes/${home.id}/chat`, { text: "Turn off the kitchen lights" }, token);
  assert.equal(r.status, 200);
  assert.match(r.data.reply, /Kitchen lights off/);
  assert.equal(r.data.engine, "rules");
  assert.equal(dev(r.data.devices, "Kitchen lights").state.on, false);

  r = await api.post(`/homes/${home.id}/chat`, { text: "set the AC to 21 and dim the bedroom to 30%" }, token);
  assert.equal(dev(r.data.devices, "Living room AC").state.temp, 21);
  assert.equal(dev(r.data.devices, "Bedroom lights").state.level, 30);

  r = await api.post(`/homes/${home.id}/chat`, { text: "is the front door locked?" }, token);
  assert.match(r.data.reply, /Front door: unlocked/);

  r = await api.post(`/homes/${home.id}/chat`, { text: "what is the meaning of life" }, token);
  assert.equal(r.data.engine, "none"); // no Claude configured: helpful fallback, nothing changed
  assert.match(r.data.reply, /Try things like/);
  assert.equal(r.data.credits, 50); // rules are free
});

test("locks and alarms always wait for a yes, in chat and in the console", async () => {
  const { api } = setup();
  const { token, home } = await signup(api);
  let r = await api.post(`/homes/${home.id}/chat`, { text: "good night" }, token);
  assert.match(r.data.reply, /Good night/);
  assert.match(r.data.reply, /Lock Front door and arm Alarm\? Reply yes to confirm/);
  assert.equal(dev(r.data.devices, "Front door").state.locked, false, "not locked before the yes");
  assert.equal(dev(r.data.devices, "TV").state.on, false);
  r = await api.post(`/homes/${home.id}/chat`, { text: "yes" }, token);
  assert.equal(dev(r.data.devices, "Front door").state.locked, true);
  assert.equal(dev(r.data.devices, "Alarm").state.armed, true);

  r = await api.post(`/homes/${home.id}/chat`, { text: "unlock the door" }, token);
  assert.ok(r.data.pending);
  r = await api.post(`/homes/${home.id}/chat`, { text: "no" }, token);
  assert.match(r.data.reply, /left it as it is/);
  assert.equal(dev(r.data.devices, "Front door").state.locked, true);

  const door = dev(r.data.devices, "Front door");
  const tap = await api.post(`/homes/${home.id}/devices/${door.id}/action`, { op: "unlock" }, token);
  assert.equal(tap.status, 409);
  assert.equal(tap.data.error.code, "needs_confirmation");
  const ok = await api.post(`/homes/${home.id}/devices/${door.id}/action`, { op: "unlock", confirm: true }, token);
  assert.equal(ok.data.device.state.locked, false);
});

test("Claude handles loose requests through validated tool calls and spends credits", async () => {
  const calls: any[] = [];
  const llm: Llm = {
    model: "claude-opus-5-5",
    async create(p: any): Promise<LlmMessage> {
      calls.push(p);
      const usage = { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      if (calls.length === 1) {
        const ids = Object.fromEntries([...p.system[0].text.matchAll(/- (dev_\S+) \| ([^|]+) \|/g)].map((m: RegExpMatchArray) => [m[2].trim(), m[1]]));
        return { stop_reason: "tool_use", usage, content: [{ type: "tool_use", id: "tu_1", name: "control_devices", input: { actions: [{ device_id: ids["TV"], op: "on" }, { device_id: ids["Front door"], op: "lock" }, { device_id: "dev_fake", op: "on" }] } }] };
      }
      return { stop_reason: "end_turn", usage, content: [{ type: "text", text: "Movie time. The TV is on." }] };
    },
  };
  const { api, db } = setup({ llm });
  const { token, home, userId } = await signup(api);
  const r = await api.post(`/homes/${home.id}/chat`, { text: "abeg make the place ready for movie night" }, token);
  assert.equal(r.data.engine, "claude");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].output_config, { effort: "low" });
  assert.equal(calls[0].tools[0].strict, true);
  assert.equal(dev(r.data.devices, "TV").state.on, true);
  assert.equal(dev(r.data.devices, "Front door").state.locked, false, "Claude can't skip the confirmation");
  assert.match(r.data.reply, /Movie time\. The TV is on\. Lock Front door\? Reply yes to confirm\./);
  const toolResult = JSON.parse(calls[1].messages.at(-1).content[0].content);
  assert.equal(toolResult.unknown_device_ids, 1);
  assert.ok(creditBalance(db, userId) < 50);
  const u = db.prepare("select engine, model, input_tokens, credits from usage where engine = 'claude'").get() as any;
  assert.equal(u.input_tokens, 2400);
  assert.ok(u.credits >= 1);

  const yes = await api.post(`/homes/${home.id}/chat`, { text: "yes" }, token);
  assert.equal(dev(yes.data.devices, "Front door").state.locked, true);
});

test("Telegram: linking by code, then texting the home", async () => {
  const { api, messenger } = setup();
  const { token } = await signup(api);
  assert.equal((await api.post("/channels/telegram", {}, undefined, { "x-telegram-bot-api-secret-token": "wrong" })).status, 401);

  await telegramSay(api, 555, "turn off the TV", 1);
  assert.match(messenger.to("555")[0], /To connect this chat/);

  const code = (await api.post("/me/link-code", {}, token)).data.code;
  await telegramSay(api, 555, `/start ${code}`, 2);
  assert.match(messenger.to("555")[1], /Connected, Ada/);
  await telegramSay(api, 555, "office lights off", 3);
  assert.match(messenger.to("555")[2], /Office lights off/);
  await telegramSay(api, 555, "office lights off", 3); // Telegram retry of the same update: ignored
  assert.equal(messenger.to("555").length, 3);
  const conns = await api.get("/me/connections", token);
  assert.equal(conns.data.connections[0].channel, "telegram");
});

test("short-let: guest on WhatsApp checks in and out, cleaner is told, owner sees it all", async () => {
  const { api, app, db, messenger, ctx } = setup();
  const { token } = await signup(api, "host@example.com", "Tunde Host");
  const unit = (await api.post("/homes", { name: "Apartment 4B", kind: "unit", virtual: true }, token)).data.home;
  const cleaner = (await api.post("/cleaners", { name: "Grace Okon", phone: "+234 803 000 1111" }, token)).data.cleaner;
  await api.patch(`/homes/${unit.id}/stay`, { cleanerId: cleaner.id, cleaningHours: 3 }, token);
  const hostCode = (await api.post("/me/link-code", {}, token)).data.code;
  await whatsappPost(app, "2348011112222", hostCode);
  await whatsappPost(app, "2348011112222", "use apartment 4b");

  const now = Date.now();
  const b = (await api.post(`/homes/${unit.id}/bookings`, { guestName: "Chioma Eze", checkIn: now - 10 * 60_000, checkOut: now + 86_400_000 }, token)).data.booking;
  assert.match(b.join_code, /^STAY-/);
  const guestCode = b.codes.find((c: any) => c.holder === "guest").code;
  assert.match(guestCode, /^\d{6}$/);

  // WhatsApp signature is checked
  const bad = await app.request("/channels/whatsapp", { method: "POST", headers: { "x-hub-signature-256": "sha256=00" }, body: "{}" });
  assert.equal(bad.status, 401);
  const verify = await app.request("/channels/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42");
  assert.equal(await verify.text(), "42");

  const guest = "2349099998888";
  await whatsappPost(app, guest, `Hi, my code is ${b.join_code.toLowerCase()}`);
  assert.match(messenger.to(guest).at(-1)!, new RegExp(`door code for Apartment 4B is ${guestCode}`));
  await whatsappPost(app, guest, "I'm here");
  assert.match(messenger.to(guest).at(-1)!, /Welcome, Chioma\. Your door code is \d{6}/);
  assert.equal(getBooking(db, b.id)!.status, "checked_in");
  assert.ok(messenger.to("2348011112222").some((t) => /Chioma Eze has checked in/.test(t)), "host told on WhatsApp");

  await whatsappPost(app, guest, "AC to 22");
  assert.match(messenger.to(guest).at(-1)!, /AC at 22°/);
  await whatsappPost(app, guest, "turn off the alarm");
  assert.doesNotMatch(messenger.to(guest).at(-1)!, /Alarm off/, "guests can't touch the alarm");

  await whatsappPost(app, guest, "We're checking out now, thanks!");
  assert.match(messenger.to(guest).at(-1)!, /locked the door behind you/);
  assert.equal(getBooking(db, b.id)!.status, "cleaning");
  const units = (await api.get("/properties", token)).data.units;
  assert.equal(units.find((u: any) => u.id === unit.id).state, "cleaning");
  const detail = (await api.get(`/homes/${unit.id}`, token)).data;
  assert.equal(dev(detail.devices, "Front door").state.locked, true);
  assert.equal(dev(detail.devices, "Living room AC").state.on, false);
  const stay = (await api.get(`/homes/${unit.id}/stay`, token)).data.bookings[0];
  assert.equal(stay.codes.find((c: any) => c.holder === "guest").active, false, "guest code revoked");
  const cleanerCode = stay.codes.find((c: any) => c.holder === "cleaner").code;

  const toCleaner = messenger.to("2348030001111");
  assert.match(toCleaner.at(-1)!, new RegExp(`Apartment 4B is ready for cleaning\\. Door code ${cleanerCode}`));
  assert.ok(messenger.to("2348011112222").some((t) => /Chioma Eze checked out at Apartment 4B.*Grace Okon has been sent a door code/.test(t)));

  // The cleaner replies from the phone the host entered: recognised without any code.
  await whatsappPost(app, "2348030001111", "Start");
  assert.match(messenger.to("2348030001111").at(-1)!, /Lights are on in Apartment 4B/);
  await whatsappPost(app, "2348030001111", "done");
  assert.match(messenger.to("2348030001111").at(-1)!, /marked ready and locked/);
  assert.equal(getBooking(db, b.id)!.status, "done");
  assert.ok(messenger.to("2348011112222").some((t) => /Apartment 4B is clean and ready/.test(t)));
  const notes = (await api.get("/me/notifications", token)).data.notifications.map((n: any) => n.title);
  assert.ok(notes.includes("Unit ready") && notes.includes("Guest checked out"));

  // Another stay that runs past check-out without the guest saying so: checked out automatically.
  const b2 = (await api.post(`/homes/${unit.id}/bookings`, { guestName: "Late Leaver", checkIn: now + 2 * 86_400_000, checkOut: now + 3 * 86_400_000 }, token)).data.booking;
  await api.post(`/bookings/${b2.id}/check-in`, {}, token);
  await staysTick(ctx, now + 3 * 86_400_000 + 1000);
  assert.equal(getBooking(db, b2.id)!.status, "cleaning");
  await staysTick(ctx, now + 3 * 86_400_000 + 4 * 3600_000);
  assert.ok(messenger.to("2348011112222").some((t) => /still isn't marked clean/.test(t)));
  // Owner-side simulator works too
  const sim = await api.post(`/bookings/${b2.id}/simulate`, { as: "cleaner", text: "done" }, token);
  assert.match(sim.data.reply, /marked ready/);
});

test("Rudi Local: a hub talks to a real Home Assistant API over the outgoing socket", async () => {
  // Fake Home Assistant
  const haStates: Record<string, any> = {
    "light.porch": { entity_id: "light.porch", state: "off", attributes: { friendly_name: "Porch light", supported_color_modes: ["onoff"] } },
    "lock.front_door": { entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Front door" } },
    "sensor.temp": { entity_id: "sensor.temp", state: "28", attributes: {} },
  };
  const serviceCalls: string[] = [];
  const ha: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer ha-token") { res.writeHead(401); return res.end(); }
      const send = (x: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(x)); };
      if (req.url === "/api/states") return send(Object.values(haStates));
      if (req.url === "/api/template") { res.writeHead(200); return res.end("light.porch|Entry\nlock.front_door|Entry\n"); }
      const st = req.url!.match(/^\/api\/states\/(.+)$/);
      if (st) return send(haStates[st[1]]);
      const sv = req.url!.match(/^\/api\/services\/(\w+)\/(\w+)$/);
      if (sv) {
        const data = JSON.parse(body);
        serviceCalls.push(`${sv[1]}.${sv[2]} ${data.entity_id}`);
        const s = haStates[data.entity_id];
        if (sv[2] === "turn_on") s.state = "on"; if (sv[2] === "turn_off") s.state = "off";
        if (sv[2] === "lock") s.state = "locked"; if (sv[2] === "unlock") s.state = "unlocked";
        return send([]);
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => ha.listen(0, r));

  const { app, hub, db, api } = setup();
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => server.once("listening", r));
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, token));
  });
  const apiPort = (server.address() as AddressInfo).port, haPort = (ha.address() as AddressInfo).port;

  try {
    const { token } = await signup(api);
    const home = (await api.post("/homes", { name: "Real house" }, token)).data.home;
    const hubToken = (await api.post(`/homes/${home.id}/hub/token`, {}, token)).data.token;
    const agent = startHub({ rudiUrl: `ws://127.0.0.1:${apiPort}/hub/connect`, token: hubToken, haUrl: `http://127.0.0.1:${haPort}`, haToken: "ha-token", pollMs: 200, settleMs: 10, log: () => {} });
    try {
      let detail: any;
      for (let i = 0; i < 50; i++) {
        detail = (await api.get(`/homes/${home.id}`, token)).data;
        if (detail.devices.length === 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(detail.hub.connected, true);
      assert.deepEqual(detail.devices.map((d: any) => `${d.name}:${d.room}:${d.provider}`).sort(), ["Front door:Entry:hub", "Porch light:Entry:hub"]);

      let r = await api.post(`/homes/${home.id}/chat`, { text: "turn on the porch light" }, token);
      assert.match(r.data.reply, /Porch light on/);
      assert.ok(serviceCalls.includes("light.turn_on light.porch"));
      r = await api.post(`/homes/${home.id}/chat`, { text: "unlock the front door" }, token);
      assert.ok(r.data.pending);
      assert.ok(!serviceCalls.some((c) => c.startsWith("lock.unlock")), "nothing sent to the lock before the yes");
      r = await api.post(`/homes/${home.id}/chat`, { text: "yes" }, token);
      assert.ok(serviceCalls.includes("lock.unlock lock.front_door"));
      assert.equal(dev(r.data.devices, "Front door").state.locked, false);

      // A change made in Home Assistant itself shows up in Rudi.
      haStates["light.porch"].state = "off";
      for (let i = 0; i < 40; i++) {
        const d = dev((await api.get(`/homes/${home.id}`, token)).data.devices, "Porch light");
        if (d.state.on === false) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(dev((await api.get(`/homes/${home.id}`, token)).data.devices, "Porch light").state.on, false);
    } finally { agent.stop(); }

    // Hub gone: commands fail clearly and the device shows offline.
    await new Promise((r) => setTimeout(r, 100));
    const r = await api.post(`/homes/${home.id}/chat`, { text: "turn on the porch light" }, token);
    assert.match(r.data.reply, /Rudi Local is offline/);
    void db;
  } finally {
    wss.close(); server.close(); ha.close();
  }
});

test("Tuya Cloud: signed requests, device import and commands (against a fake)", async () => {
  const seen: { path: string; headers: Record<string, string>; body?: string }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://tuya.test", "");
    seen.push({ path, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (path.startsWith("/v1.0/token")) return ok({ access_token: "tok", expire_time: 7200 });
    if (path.startsWith("/v1.0/users/")) return ok([
      { id: "tuya1", name: "Parlour bulb", category: "dj", online: true, status: [{ code: "switch_led", value: true }, { code: "bright_value_v2", value: 500 }] },
      { id: "tuya2", name: "Water heater", category: "kg", online: true, status: [{ code: "switch_1", value: false }] },
      { id: "tuya3", name: "Weird gadget", category: "zz", online: true },
    ]);
    if (path.includes("/commands")) return ok(true);
    return new Response(JSON.stringify({ success: false, msg: "nope" }));
  }) as unknown as typeof fetch;
  const tuya = new TuyaProvider({ accessId: "id", accessSecret: "secret", baseUrl: "https://tuya.test", fetch: fakeFetch });
  const db = testDb([...rudiMigrations, ...growthMigrations]);
  const r = buildRudi({ db, tuya, messenger: new MemoryMessenger() });
  const api = client(r.app);
  const { token } = await signup(api);
  const home = (await api.post("/homes", { name: "Tuya flat" }, token)).data.home;
  const imp = await api.post(`/homes/${home.id}/tuya/link`, { tuyaUid: "eu123456" }, token);
  assert.deepEqual(imp.data, { found: 3, added: 2 });
  const chat = await api.post(`/homes/${home.id}/chat`, { text: "turn on the water heater" }, token);
  assert.match(chat.data.reply, /Water heater on/);
  const cmd = seen.find((s) => s.path.includes("/commands"))!;
  assert.equal(cmd.headers.access_token, "tok");
  assert.match(cmd.headers.sign, /^[A-F0-9]{64}$/);
  assert.deepEqual(JSON.parse(cmd.body!), { commands: [{ code: "switch_1", value: true }] });
});

test("staff see setup requests and can grant credits", async () => {
  const { api, db } = setup();
  const { token, userId } = await signup(api);
  const req = await api.post("/setup-requests", { offer: "properties", protocol: "Zigbee locks, Wi-Fi AC", address: "Lekki Phase 1", units: 6 }, token);
  assert.equal(req.status, 201);
  db.prepare("update users set role = 'admin' where id = ?").run(userId);
  const list = await api.get("/admin/setup-requests", token);
  assert.equal(list.data.requests[0].units, 6);
  const g = await api.post(`/admin/users/${userId}/credits`, { credits: 500 }, token);
  assert.equal(g.data.balance, 550);
  const stats = await api.get("/admin/rudi/stats", token);
  assert.equal(stats.data.openSetupRequests, 1);
});
