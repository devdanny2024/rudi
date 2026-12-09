import { createHmac, createHash, randomUUID } from "node:crypto";
import { now, type DB } from "@platform/core";
import { addDevice, getDevice, saveState } from "./homes.js";
import { applyOp, type Action, type Device, type DeviceState, type Kind } from "./model.js";

/** A way of reaching real devices. Rudi never shows device credentials to the AI: providers sit behind the safety checks. */
export interface DeviceProvider {
  readonly name: string;
  /** Carry out one action; resolve with the state the device reports afterwards. Throw ProviderError when it can't. */
  execute(device: Device, action: Action): Promise<DeviceState>;
  /** Program a keypad code on a lock, valid between two times. Returns false if this provider/lock can't hold codes. */
  setAccessCode?(lock: Device, code: { id: string; code: string; name: string; startsAt: number; endsAt: number }): Promise<boolean>;
  removeAccessCode?(lock: Device, codeId: string): Promise<void>;
}

export class ProviderError extends Error {
  constructor(message: string, public offline = false) { super(message); }
}

export type Providers = Record<string, DeviceProvider>;

/** Rudi's virtual home: state lives in the database, every action succeeds. */
export const simProvider: DeviceProvider = {
  name: "sim",
  async execute(d, a) { return applyOp(d.state, d.kind, a); },
  async setAccessCode() { return true; },
  async removeAccessCode() {},
};

export type ActionResult = { action: Action; device: Device; ok: boolean; state?: DeviceState; error?: string };

/** Run already-validated actions against their providers and store what the devices report. */
export async function runActions(db: DB, providers: Providers, actions: Action[]): Promise<ActionResult[]> {
  return Promise.all(actions.map(async (action): Promise<ActionResult> => {
    const device = getDevice(db, action.deviceId);
    if (!device) return { action, device: { id: action.deviceId, name: "That device" } as Device, ok: false, error: "That device no longer exists." };
    const p = providers[device.provider];
    if (!p) return { action, device, ok: false, error: `${device.name} isn't connected yet.` };
    try {
      const state = await p.execute(device, action);
      saveState(db, device.id, state, true);
      return { action, device, ok: true, state };
    } catch (e) {
      if (e instanceof ProviderError && e.offline) saveState(db, device.id, device.state, false);
      return { action, device, ok: false, error: e instanceof ProviderError ? e.message : `${device.name} didn't respond.` };
    }
  }));
}

// ---------------------------------------------------------------- Tuya Cloud

/**
 * Tuya Cloud (Smart Life / Tuya Wi-Fi switches customers already own). Needs a Tuya IoT Platform cloud project:
 * TUYA_ACCESS_ID, TUYA_ACCESS_SECRET, TUYA_BASE_URL (data centre, e.g. https://openapi.tuyaeu.com), and the customer's
 * Smart Life account linked to that project (gives a Tuya user id per home).
 * Signing follows Tuya's "new signature" scheme: HMAC-SHA256(clientId + accessToken + t + nonce + stringToSign).
 * Built from Tuya's documentation and tested against a fake server only: verify with a real project before relying on it.
 */
export type TuyaConfig = { accessId: string; accessSecret: string; baseUrl: string; fetch?: typeof fetch };

/** Tuya category -> Rudi kind, and the data-point codes Rudi uses for each kind. */
const TUYA_KINDS: Record<string, Kind> = { dj: "dimmer", dd: "light", kg: "switch", cz: "plug", pc: "plug", kt: "ac", fs: "fan", cl: "curtain", ms: "lock", mal: "alarm" };

export function tuyaCommands(kind: Kind, a: Action): { code: string; value: unknown }[] | null {
  const sw = kind === "light" || kind === "dimmer" ? "switch_led" : kind === "ac" || kind === "fan" ? "switch" : "switch_1";
  switch (a.op) {
    case "on": return [{ code: sw, value: true }];
    case "off": return [{ code: sw, value: false }];
    case "set_level":
      if (kind === "curtain") return [{ code: "percent_control", value: a.value }];
      return [{ code: "switch_led", value: (a.value ?? 0) > 0 }, { code: "bright_value_v2", value: Math.max(10, Math.round((a.value ?? 0) * 10)) }];
    case "set_temp": return [{ code: "switch", value: true }, { code: "temp_set", value: a.value }];
    case "open": return kind === "curtain" ? [{ code: "control", value: "open" }] : null;
    case "close": return kind === "curtain" ? [{ code: "control", value: "close" }] : null;
    default: return null; // locks and alarms over Tuya Cloud need Tuya's extra door-lock APIs; use Rudi Local for those
  }
}

export class TuyaProvider implements DeviceProvider {
  readonly name = "tuya";
  private token: { value: string; until: number } | null = null;
  constructor(private cfg: TuyaConfig) {}

  private sign(method: string, path: string, body: string, accessToken: string) {
    const t = String(Date.now()), nonce = randomUUID();
    const contentHash = createHash("sha256").update(body).digest("hex");
    const stringToSign = [method, contentHash, "", path].join("\n");
    const sign = createHmac("sha256", this.cfg.accessSecret).update(this.cfg.accessId + accessToken + t + nonce + stringToSign).digest("hex").toUpperCase();
    return { client_id: this.cfg.accessId, sign, t, nonce, sign_method: "HMAC-SHA256", ...(accessToken ? { access_token: accessToken } : {}) };
  }

  async request<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const f = this.cfg.fetch ?? fetch;
    const needsToken = !path.startsWith("/v1.0/token");
    const accessToken = needsToken ? await this.accessToken() : "";
    const raw = body === undefined ? "" : JSON.stringify(body);
    const res = await f(this.cfg.baseUrl + path, {
      method, body: raw || undefined,
      headers: { "content-type": "application/json", ...this.sign(method, path, raw, accessToken) },
      signal: AbortSignal.timeout(8000),
    }).catch(() => { throw new ProviderError("Tuya Cloud isn't reachable right now.", true); });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; msg?: string; code?: number };
    if (!data.success) throw new ProviderError(`Tuya said: ${data.msg ?? `error ${data.code ?? res.status}`}`, data.code === 2001 /* device offline */);
    return data.result as T;
  }

  private async accessToken() {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const r = await this.request<{ access_token: string; expire_time: number }>("GET", "/v1.0/token?grant_type=1");
    this.token = { value: r.access_token, until: Date.now() + r.expire_time * 1000 };
    return r.access_token;
  }

  async execute(d: Device, a: Action): Promise<DeviceState> {
    const commands = tuyaCommands(d.kind, a);
    if (!commands) throw new ProviderError(`${d.name} can't be controlled through Tuya Cloud. Rudi Local can do it.`);
    await this.request("POST", `/v1.0/iot-03/devices/${d.providerRef}/commands`, { commands });
    return applyOp(d.state, d.kind, a);
  }

  /** Import (or refresh) every device on the customer's linked Smart Life account into a home. */
  async importDevices(db: DB, homeId: string, tuyaUid: string) {
    const list = await this.request<{ id: string; name: string; category: string; online: boolean; status?: { code: string; value: unknown }[] }[]>("GET", `/v1.0/users/${tuyaUid}/devices`);
    let added = 0;
    for (const t of list) {
      const kind = TUYA_KINDS[t.category];
      if (!kind) continue;
      const st = Object.fromEntries((t.status ?? []).map((s) => [s.code, s.value]));
      const state: DeviceState = { on: Boolean(st.switch_led ?? st.switch_1 ?? st.switch ?? false) };
      if (st.bright_value_v2 !== undefined) state.level = Math.round(Number(st.bright_value_v2) / 10);
      if (st.temp_set !== undefined) state.temp = Number(st.temp_set);
      const existing = db.prepare("select id from devices where home_id = ? and provider = 'tuya' and provider_ref = ?").get(homeId, t.id) as { id: string } | undefined;
      if (existing) saveState(db, existing.id, state, t.online);
      else { addDevice(db, { homeId, name: t.name, kind, provider: "tuya", providerRef: t.id, state, online: t.online }); added++; }
    }
    db.prepare("update devices set updated_at = ? where home_id = ? and provider = 'tuya'").run(now(), homeId);
    return { found: list.length, added };
  }
}
