import type { WebSocket } from "ws";
import { now, randomId, randomToken, sha256, type DB } from "@platform/core";
import { addDevice, addRoom, saveState } from "./homes.js";
import { KINDS, type Action, type Device, type DeviceState, type Kind } from "./model.js";
import { ProviderError, type DeviceProvider } from "./devices.js";

/**
 * Rudi Local: a small box in the home (Raspberry Pi or mini PC) running Home Assistant with a Zigbee dongle, plus the
 * `rudi-hub` agent. The agent dials OUT to this API over a WebSocket, so no port on the home's router is ever opened
 * (Home Assistant and cameras must never be exposed to the internet). Commands go down that socket; states come up.
 *
 * Protocol (JSON text frames):
 *   hub -> cloud  { type: "hello", name, version, devices: HubDevice[] } | { type: "state", ref, state, online } | { type: "result", id, ok, state?, error? }
 *   cloud -> hub  { type: "command", id, ref, op, value? } | { type: "set_code", id, ref, codeId, code, name, startsAt, endsAt } | { type: "clear_code", id, ref, codeId }
 */
export type HubDevice = { ref: string; name: string; kind: string; room?: string; state?: DeviceState; online?: boolean };

type Waiter = { resolve: (v: { ok: boolean; state?: DeviceState; error?: string }) => void; timer: NodeJS.Timeout };

export class HubManager implements DeviceProvider {
  readonly name = "hub";
  private sockets = new Map<string, WebSocket>();
  private waiting = new Map<string, Waiter>();
  constructor(private db: DB, private timeoutMs = 8000) {}

  /** New pairing token for a home's hub (replaces any earlier one). Shown to the owner once. */
  issueToken(homeId: string): string {
    const token = `rudi_hub_${randomToken()}`;
    const existing = this.db.prepare("select id from hubs where home_id = ?").get(homeId) as { id: string } | undefined;
    if (existing) this.db.prepare("update hubs set token_hash = ? where id = ?").run(sha256(token), existing.id);
    else this.db.prepare("insert into hubs (id, home_id, token_hash, created_at) values (?, ?, ?, ?)").run(randomId("hub"), homeId, sha256(token), now());
    this.sockets.get(homeId)?.close(4401, "token replaced");
    return token;
  }

  status(homeId: string) {
    const h = this.db.prepare("select name, info, last_seen_at from hubs where home_id = ?").get(homeId) as { name: string; info: string | null; last_seen_at: number | null } | undefined;
    return h ? { paired: true, connected: this.sockets.has(homeId), name: h.name, lastSeenAt: h.last_seen_at, info: h.info ? JSON.parse(h.info) : null } : { paired: false, connected: false };
  }

  /** Called with a freshly upgraded socket and the bearer token it presented. */
  attach(ws: WebSocket, token: string | undefined) {
    const hub = token ? (this.db.prepare("select id, home_id from hubs where token_hash = ?").get(sha256(token)) as { id: string; home_id: string } | undefined) : undefined;
    if (!hub) { ws.close(4401, "unknown hub token"); return; }
    const homeId = hub.home_id;
    this.sockets.get(homeId)?.close(4409, "replaced by a newer connection");
    this.sockets.set(homeId, ws);
    this.touch(homeId);

    ws.on("message", (raw) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      this.touch(homeId);
      if (m.type === "hello") this.onHello(homeId, m);
      else if (m.type === "state" && typeof m.ref === "string") this.onState(homeId, m.ref, m.state, m.online !== false);
      else if (m.type === "result" && typeof m.id === "string") {
        const w = this.waiting.get(m.id);
        if (w) { clearTimeout(w.timer); this.waiting.delete(m.id); w.resolve({ ok: !!m.ok, state: m.state, error: m.error }); }
      }
    });
    ws.on("close", () => {
      if (this.sockets.get(homeId) !== ws) return;
      this.sockets.delete(homeId);
      this.db.prepare("update devices set online = 0 where home_id = ? and provider = 'hub'").run(homeId);
    });
    const ping = setInterval(() => (ws.readyState === ws.OPEN ? ws.ping() : clearInterval(ping)), 25_000);
    ws.on("close", () => clearInterval(ping));
  }

  private touch(homeId: string) { this.db.prepare("update hubs set last_seen_at = ? where home_id = ?").run(now(), homeId); }

  private onHello(homeId: string, m: { name?: string; version?: string; devices?: HubDevice[] }) {
    this.db.prepare("update hubs set name = coalesce(?, name), info = ? where home_id = ?").run(m.name ?? null, JSON.stringify({ version: m.version ?? null, devices: m.devices?.length ?? 0 }), homeId);
    const rooms = new Map((this.db.prepare("select id, name from rooms where home_id = ?").all(homeId) as { id: string; name: string }[]).map((r) => [r.name.toLowerCase(), r.id]));
    const seen = new Set<string>();
    for (const d of m.devices ?? []) {
      if (!d?.ref || !KINDS.includes(d.kind as Kind)) continue;
      seen.add(d.ref);
      let roomId: string | null = null;
      if (d.room) { roomId = rooms.get(d.room.toLowerCase()) ?? null; if (!roomId) { roomId = addRoom(this.db, homeId, d.room); rooms.set(d.room.toLowerCase(), roomId); } }
      const ex = this.db.prepare("select id from devices where home_id = ? and provider = 'hub' and provider_ref = ?").get(homeId, d.ref) as { id: string } | undefined;
      if (ex) saveState(this.db, ex.id, d.state ?? {}, d.online !== false);
      else addDevice(this.db, { homeId, roomId, name: String(d.name).slice(0, 80), kind: d.kind as Kind, provider: "hub", providerRef: d.ref, state: d.state ?? {}, online: d.online !== false });
    }
    // Devices the hub no longer reports stay listed (names, rooms and aliases are kept) but show as offline.
    for (const r of this.db.prepare("select id, provider_ref from devices where home_id = ? and provider = 'hub'").all(homeId) as { id: string; provider_ref: string }[])
      if (!seen.has(r.provider_ref)) this.db.prepare("update devices set online = 0 where id = ?").run(r.id);
  }

  private onState(homeId: string, ref: string, state: DeviceState, online: boolean) {
    const d = this.db.prepare("select id from devices where home_id = ? and provider = 'hub' and provider_ref = ?").get(homeId, ref) as { id: string } | undefined;
    if (d) saveState(this.db, d.id, state ?? {}, online);
  }

  private send(homeId: string, msg: Record<string, unknown>) {
    const ws = this.sockets.get(homeId);
    if (!ws || ws.readyState !== ws.OPEN) throw new ProviderError("Rudi Local is offline. Check the hub's power and internet.", true);
    const id = randomId("cmd");
    return new Promise<{ ok: boolean; state?: DeviceState; error?: string }>((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ ok: false, error: "timeout" }); }, this.timeoutMs);
      this.waiting.set(id, { resolve, timer });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  async execute(d: Device, a: Action): Promise<DeviceState> {
    const r = await this.send(d.homeId, { type: "command", ref: d.providerRef, op: a.op, value: a.value });
    if (r.error === "timeout") throw new ProviderError(`${d.name} didn't respond in time.`);
    if (!r.ok) throw new ProviderError(r.error ? `${d.name}: ${r.error}` : `${d.name} didn't respond.`, r.error === "unavailable");
    return r.state ?? d.state;
  }

  async setAccessCode(lock: Device, c: { id: string; code: string; name: string; startsAt: number; endsAt: number }) {
    const r = await this.send(lock.homeId, { type: "set_code", ref: lock.providerRef, codeId: c.id, code: c.code, name: c.name, startsAt: c.startsAt, endsAt: c.endsAt });
    return r.ok;
  }
  async removeAccessCode(lock: Device, codeId: string) {
    await this.send(lock.homeId, { type: "clear_code", ref: lock.providerRef, codeId }).catch(() => undefined);
  }
}
