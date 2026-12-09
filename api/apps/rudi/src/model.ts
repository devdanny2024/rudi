/** What a device is, what can be done to it, and how risky each action is. Shared by the brain, providers and routes. */

export const KINDS = ["light", "dimmer", "switch", "plug", "ac", "fan", "tv", "lock", "alarm", "gate", "curtain", "camera", "sensor"] as const;
export type Kind = (typeof KINDS)[number];

export const OPS = ["on", "off", "set_level", "set_temp", "lock", "unlock", "arm", "disarm", "open", "close"] as const;
export type Op = (typeof OPS)[number];

export type DeviceState = { on?: boolean; level?: number; temp?: number; locked?: boolean; armed?: boolean; open?: boolean; [k: string]: unknown };

export type Device = {
  id: string; homeId: string; roomId: string | null; room: string | null; name: string; kind: Kind;
  provider: string; providerRef: string | null; aliases: string[]; state: DeviceState; online: boolean; enabled: boolean;
};

export type Action = { deviceId: string; op: Op; value?: number };

/** Which actions each kind accepts. */
const ALLOWED: Record<Kind, Op[]> = {
  light: ["on", "off"],
  dimmer: ["on", "off", "set_level"],
  switch: ["on", "off"],
  plug: ["on", "off"],
  fan: ["on", "off"],
  tv: ["on", "off"],
  ac: ["on", "off", "set_temp"],
  lock: ["lock", "unlock"],
  alarm: ["arm", "disarm"],
  gate: ["open", "close"],
  curtain: ["open", "close", "set_level"],
  camera: [],
  sensor: [],
};
export const allows = (kind: Kind, op: Op) => ALLOWED[kind].includes(op);

/**
 * Brand trust rule: locks, gates and alarms ALWAYS ask the person to confirm, whatever the channel, whoever asks,
 * and however the request was understood. The check is here, in code, not in a prompt.
 */
export const SECURITY_KINDS: Kind[] = ["lock", "alarm", "gate"];
export const needsConfirmation = (kind: Kind) => SECURITY_KINDS.includes(kind);

export function validateAction(d: Device, a: Action): string | null {
  if (!d.enabled) return `${d.name} is switched off in Rudi.`;
  if (!allows(d.kind, a.op)) return `${d.name} can't do that.`;
  if (a.op === "set_level" && (a.value === undefined || a.value < 0 || a.value > 100)) return "Brightness must be between 0 and 100 percent.";
  if (a.op === "set_temp" && (a.value === undefined || a.value < 16 || a.value > 30)) return "Set the air conditioning between 16° and 30°.";
  return null;
}

/** The state a device should have after an action (providers may report back something different, which wins). */
export function applyOp(s: DeviceState, kind: Kind, a: Action): DeviceState {
  const n = { ...s };
  switch (a.op) {
    case "on": n.on = true; if (kind === "dimmer" && !n.level) n.level = 100; break;
    case "off": n.on = false; break;
    case "set_level": n.level = a.value; n.on = (a.value ?? 0) > 0; if (kind === "curtain") n.open = (a.value ?? 0) > 0; break;
    case "set_temp": n.temp = a.value; n.on = true; break;
    case "lock": n.locked = true; break;
    case "unlock": n.locked = false; break;
    case "arm": n.armed = true; break;
    case "disarm": n.armed = false; break;
    case "open": n.open = true; break;
    case "close": n.open = false; break;
  }
  return n;
}

export function describeState(d: Pick<Device, "kind" | "state" | "online">): string {
  if (!d.online) return "offline";
  const s = d.state;
  switch (d.kind) {
    case "dimmer": return s.on ? `on at ${s.level ?? 100}%` : "off";
    case "ac": return s.on ? `on, ${s.temp ?? 24}°` : "off";
    case "lock": return s.locked ? "locked" : "unlocked";
    case "alarm": return s.armed ? "armed" : "off";
    case "gate": case "curtain": return s.open ? "open" : "closed";
    case "camera": case "sensor": return String(s.summary ?? "online");
    default: return s.on ? "on" : "off";
  }
}

export function describeAction(d: Pick<Device, "name" | "kind">, a: Action): string {
  switch (a.op) {
    case "on": return `turn on ${d.name}`;
    case "off": return `turn off ${d.name}`;
    case "set_level": return d.kind === "curtain" ? `open ${d.name} to ${a.value}%` : `set ${d.name} to ${a.value}%`;
    case "set_temp": return `set ${d.name} to ${a.value}°`;
    case "lock": return `lock ${d.name}`;
    case "unlock": return `unlock ${d.name}`;
    case "arm": return `arm ${d.name}`;
    case "disarm": return `turn off ${d.name}`;
    case "open": return `open ${d.name}`;
    case "close": return `close ${d.name}`;
  }
}

export function pastTense(d: Pick<Device, "name" | "kind">, a: Action): string {
  switch (a.op) {
    case "on": return `${d.name} on`;
    case "off": return `${d.name} off`;
    case "set_level": return `${d.name} at ${a.value}%`;
    case "set_temp": return `${d.name} at ${a.value}°`;
    case "lock": return `${d.name} locked`;
    case "unlock": return `${d.name} unlocked`;
    case "arm": return `${d.name} armed`;
    case "disarm": return `${d.name} off`;
    case "open": return `${d.name} open`;
    case "close": return `${d.name} closed`;
  }
}

/** "a, b and c" */
export const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
