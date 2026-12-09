#!/usr/bin/env node
/**
 * Rudi Local agent. Runs on the box next to Home Assistant (Raspberry Pi / mini PC) and dials OUT to Rudi,
 * so nothing in the home is ever exposed to the internet. Home Assistant does the radio work (Zigbee, Z-Wave,
 * Wi-Fi devices); this agent translates Rudi's commands into Home Assistant service calls and reports states back.
 *
 *   node --env-file=.env rudi-hub.mjs      (see .env.example)
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

export const VERSION = "0.1.0";

/** Home Assistant entity -> Rudi device kind (null = not something Rudi controls). */
export function kindOf(s) {
  const [domain] = s.entity_id.split(".");
  const a = s.attributes ?? {};
  switch (domain) {
    case "light": {
      const modes = a.supported_color_modes ?? [];
      return modes.length && !(modes.length === 1 && modes[0] === "onoff") ? "dimmer" : "light";
    }
    case "switch": return a.device_class === "outlet" ? "plug" : "switch";
    case "fan": return "fan";
    case "climate": return "ac";
    case "lock": return "lock";
    case "alarm_control_panel": return "alarm";
    case "cover": return ["gate", "garage"].includes(a.device_class) ? "gate" : "curtain";
    case "media_player": return a.device_class === "tv" || /tv|television/i.test(a.friendly_name ?? "") ? "tv" : null;
    default: return null;
  }
}

export function stateOf(kind, s) {
  const a = s.attributes ?? {};
  switch (kind) {
    case "dimmer": return { on: s.state === "on", level: a.brightness != null ? Math.round((a.brightness / 255) * 100) : undefined };
    case "ac": return { on: s.state !== "off", temp: a.temperature };
    case "lock": return { locked: s.state === "locked" };
    case "alarm": return { armed: s.state.startsWith("armed") || s.state === "triggered" };
    case "gate": case "curtain": return { open: s.state === "open" || s.state === "opening", level: a.current_position };
    default: return { on: s.state === "on" || s.state === "playing" || s.state === "idle" && kind === "tv" };
  }
}

/** Rudi op -> Home Assistant service call. */
export function serviceFor(kind, entity, op, value, alarmCode) {
  const [domain] = entity.split(".");
  const t = { entity_id: entity };
  switch (op) {
    case "on": return kind === "ac" ? { domain, service: "set_hvac_mode", data: { ...t, hvac_mode: "cool" } } : { domain, service: "turn_on", data: t };
    case "off": return kind === "ac" ? { domain, service: "set_hvac_mode", data: { ...t, hvac_mode: "off" } } : { domain, service: "turn_off", data: t };
    case "set_level":
      return kind === "curtain" ? { domain, service: "set_cover_position", data: { ...t, position: value } }
        : value > 0 ? { domain, service: "turn_on", data: { ...t, brightness_pct: value } } : { domain, service: "turn_off", data: t };
    case "set_temp": return { domain, service: "set_temperature", data: { ...t, temperature: value, hvac_mode: "cool" } };
    case "lock": return { domain, service: "lock", data: t };
    case "unlock": return { domain, service: "unlock", data: t };
    case "arm": return { domain, service: "alarm_arm_away", data: { ...t, ...(alarmCode ? { code: alarmCode } : {}) } };
    case "disarm": return { domain, service: "alarm_disarm", data: { ...t, ...(alarmCode ? { code: alarmCode } : {}) } };
    case "open": return { domain, service: "open_cover", data: t };
    case "close": return { domain, service: "close_cover", data: t };
    default: return null;
  }
}

export function startHub(cfg) {
  const log = cfg.log ?? ((...a) => console.log(new Date().toISOString(), ...a));
  const ha = async (method, path, body) => {
    const res = await fetch(cfg.haUrl.replace(/\/+$/, "") + path, {
      method, headers: { authorization: `Bearer ${cfg.haToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Home Assistant ${method} ${path}: ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); } catch { return text; }
  };
  const only = cfg.entities?.length ? new Set(cfg.entities) : null;
  let known = new Map(); // entity_id -> { kind, json }
  let ws = null, stopped = false, retry = 1000, pollTimer = null;
  const slotsFile = cfg.slotsFile ?? "rudi-code-slots.json";
  const slots = existsSync(slotsFile) ? JSON.parse(readFileSync(slotsFile, "utf8")) : {};
  const [slotLo, slotHi] = (cfg.codeSlots ?? "10-29").split("-").map(Number);

  async function snapshot() {
    const states = await ha("GET", "/api/states");
    let areas = {};
    try {
      const tpl = "{% for s in states %}{{ s.entity_id }}|{{ area_name(s.entity_id) or '' }}\n{% endfor %}";
      areas = Object.fromEntries(String(await ha("POST", "/api/template", { template: tpl })).split("\n").filter(Boolean).map((l) => l.split("|")));
    } catch { /* older HA or no template access: devices arrive without rooms */ }
    const devices = [];
    for (const s of states) {
      if (only && !only.has(s.entity_id)) continue;
      const kind = kindOf(s);
      if (!kind) continue;
      devices.push({ ref: s.entity_id, name: s.attributes?.friendly_name ?? s.entity_id, kind, room: areas[s.entity_id] || undefined, state: stateOf(kind, s), online: s.state !== "unavailable" });
    }
    return devices;
  }

  const send = (m) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

  async function poll() {
    try {
      const devices = await snapshot();
      for (const d of devices) {
        const j = JSON.stringify([d.state, d.online]);
        if (known.get(d.ref)?.json !== j) { known.set(d.ref, { kind: d.kind, json: j }); send({ type: "state", ref: d.ref, state: d.state, online: d.online }); }
      }
    } catch (e) { log("poll failed:", e.message); }
    if (!stopped) pollTimer = setTimeout(poll, cfg.pollMs ?? 3000);
  }

  async function onCommand(m) {
    const entry = known.get(m.ref);
    try {
      if (m.type === "command") {
        if (!entry) return send({ type: "result", id: m.id, ok: false, error: "unavailable" });
        const call = serviceFor(entry.kind, m.ref, m.op, m.value, cfg.alarmCode);
        if (!call) return send({ type: "result", id: m.id, ok: false, error: "not supported" });
        await ha("POST", `/api/services/${call.domain}/${call.service}`, call.data);
        await new Promise((r) => setTimeout(r, cfg.settleMs ?? 600));
        const s = await ha("GET", `/api/states/${m.ref}`);
        const state = stateOf(entry.kind, s);
        known.set(m.ref, { kind: entry.kind, json: JSON.stringify([state, s.state !== "unavailable"]) });
        return send({ type: "result", id: m.id, ok: true, state });
      }
      if (m.type === "set_code") {
        if (!cfg.setCodeService) return send({ type: "result", id: m.id, ok: false, error: "codes not set up on this hub" });
        const used = new Set(Object.values(slots));
        let slot = slots[m.codeId];
        for (let i = slotLo; !slot && i <= slotHi; i++) if (!used.has(i)) slot = i;
        if (!slot) return send({ type: "result", id: m.id, ok: false, error: "no free code slots" });
        const [domain, service] = cfg.setCodeService.split(".");
        await ha("POST", `/api/services/${domain}/${service}`, { entity_id: m.ref, code_slot: slot, usercode: m.code });
        slots[m.codeId] = slot; writeFileSync(slotsFile, JSON.stringify(slots));
        return send({ type: "result", id: m.id, ok: true });
      }
      if (m.type === "clear_code") {
        const slot = slots[m.codeId];
        if (slot && cfg.clearCodeService) {
          const [domain, service] = cfg.clearCodeService.split(".");
          await ha("POST", `/api/services/${domain}/${service}`, { entity_id: m.ref, code_slot: slot });
        }
        delete slots[m.codeId]; writeFileSync(slotsFile, JSON.stringify(slots));
        return send({ type: "result", id: m.id, ok: true });
      }
    } catch (e) {
      log(`${m.type} ${m.ref} failed:`, e.message);
      send({ type: "result", id: m.id, ok: false, error: "Home Assistant didn't accept the command" });
    }
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(cfg.rudiUrl, { headers: { authorization: `Bearer ${cfg.token}` } });
    ws.on("open", async () => {
      retry = 1000;
      log("connected to Rudi");
      try {
        const devices = await snapshot();
        known = new Map(devices.map((d) => [d.ref, { kind: d.kind, json: JSON.stringify([d.state, d.online]) }]));
        send({ type: "hello", name: cfg.name ?? "Rudi Local", version: VERSION, devices });
        log(`reported ${devices.length} devices`);
      } catch (e) { log("Home Assistant not reachable:", e.message); send({ type: "hello", name: cfg.name ?? "Rudi Local", version: VERSION, devices: [] }); }
    });
    ws.on("message", (raw) => { let m; try { m = JSON.parse(String(raw)); } catch { return; } onCommand(m); });
    ws.on("close", (code, reason) => {
      if (stopped) return;
      if (code === 4401) log("Rudi rejected the hub token. Pair the hub again from the console.");
      log(`disconnected (${code} ${reason}); retrying in ${retry / 1000}s`);
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 60_000);
    });
    ws.on("error", (e) => log("socket error:", e.message));
  }

  connect();
  pollTimer = setTimeout(poll, cfg.pollMs ?? 3000);
  return { stop() { stopped = true; clearTimeout(pollTimer); ws?.close(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const need = ["RUDI_URL", "RUDI_HUB_TOKEN", "HA_URL", "HA_TOKEN"].filter((k) => !process.env[k]);
  if (need.length) { console.error(`Missing ${need.join(", ")}. Copy .env.example to .env and fill it in.`); process.exit(1); }
  startHub({
    rudiUrl: process.env.RUDI_URL, token: process.env.RUDI_HUB_TOKEN, haUrl: process.env.HA_URL, haToken: process.env.HA_TOKEN,
    entities: (process.env.RUDI_ENTITIES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    alarmCode: process.env.HA_ALARM_CODE || undefined, setCodeService: process.env.HA_SET_CODE_SERVICE || undefined,
    clearCodeService: process.env.HA_CLEAR_CODE_SERVICE || undefined, codeSlots: process.env.RUDI_CODE_SLOTS || undefined,
  });
}
