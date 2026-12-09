import type { Action, Device, Op } from "../model.js";

/**
 * Rule engine: understands the everyday commands instantly and for free. Anything it can't place with confidence
 * returns null and goes to Claude (when configured). It never guesses between devices: ambiguity -> null.
 */
export type Parsed =
  | { kind: "actions"; actions: Action[]; scene?: string }
  | { kind: "status"; devices: Device[] }
  | { kind: "help" };

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9%°.\s]/g, " ").replace(/\s+/g, " ").trim();

const LIGHTISH = new Set(["light", "dimmer"]);
const ROOM_WORDS: Record<string, string[]> = {
  "living room": ["living room", "lounge", "sitting room", "parlour", "parlor"],
  kitchen: ["kitchen"], bedroom: ["bedroom", "my room"], bathroom: ["bathroom", "toilet", "bath"],
  office: ["office", "study"], entry: ["entry", "entrance", "hallway", "porch", "front"],
};

function roomIn(text: string, devices: Device[]): string | null {
  const rooms = [...new Set(devices.map((d) => d.room).filter(Boolean))] as string[];
  for (const room of rooms) {
    const words = ROOM_WORDS[room.toLowerCase()] ?? [room.toLowerCase()];
    if (words.some((w) => new RegExp(`\\b${w}\\b`).test(text))) return room;
  }
  return null;
}

/** Devices named in this clause: exact name/alias first, then "<room> lights", then a unique kind word. */
function target(clause: string, devices: Device[], wantKinds?: string[]): Device[] | null {
  const pool = wantKinds ? devices.filter((d) => wantKinds.includes(d.kind)) : devices;
  const named = pool.filter((d) => [d.name, ...d.aliases].some((n) => new RegExp(`\\b${norm(n)}\\b`).test(clause)));
  if (named.length) {
    // "living room lights" matches both "Living room lights" and the alias "lights" of something else: keep the longest match
    const best = Math.max(...named.map((d) => Math.max(...[d.name, ...d.aliases].filter((n) => clause.includes(norm(n))).map((n) => n.length), 0)));
    return named.filter((d) => Math.max(...[d.name, ...d.aliases].filter((n) => clause.includes(norm(n))).map((n) => n.length), 0) === best);
  }
  const all = /\b(all|every|everything|whole house|all the)\b/.test(clause);
  const room = roomIn(clause, pool);
  const inRoom = room ? pool.filter((d) => d.room === room) : pool;
  if (/\blights?\b|\blamps?\b/.test(clause)) {
    const lights = inRoom.filter((d) => LIGHTISH.has(d.kind));
    if (room || all) return lights.length ? lights : null;
    return lights.length === 1 ? lights : null;
  }
  const KIND_WORDS: [RegExp, string][] = [[/\b(ac|aircon|air condition\w*)\b/, "ac"], [/\bfan\b/, "fan"], [/\b(tv|television)\b/, "tv"], [/\bdoor\b|\block\b/, "lock"], [/\balarm\b/, "alarm"], [/\bgate\b/, "gate"], [/\b(curtains?|blinds?)\b/, "curtain"]];
  for (const [re, kind] of KIND_WORDS) if (re.test(clause)) {
    const hits = inRoom.filter((d) => d.kind === kind);
    if (hits.length === 1 || (all && hits.length)) return hits;
    return null;
  }
  if (all && /\b(off|everything)\b/.test(clause)) return inRoom.filter((d) => ["light", "dimmer", "switch", "plug", "fan", "tv", "ac"].includes(d.kind));
  return null;
}

function clauseActions(clause: string, devices: Device[]): Action[] | null {
  const num = clause.match(/(\d{1,3})\s*(%|percent|°|degrees?|deg)?/);
  const n = num ? Number(num[1]) : undefined;
  let op: Op | null = null; let kinds: string[] | undefined;

  if (/\bunlock\b|\bopen the (front )?door\b|\blet (me|them) in\b/.test(clause)) { op = "unlock"; kinds = ["lock"]; }
  else if (/\block\b/.test(clause)) { op = "lock"; kinds = ["lock"]; }
  else if (/\b(disarm|turn off the alarm|alarm off|switch off the alarm)\b/.test(clause)) { op = "disarm"; kinds = ["alarm"]; }
  else if (/\b(arm|set the alarm|alarm on|turn on the alarm)\b/.test(clause)) { op = "arm"; kinds = ["alarm"]; }
  else if (/\bopen\b/.test(clause)) { op = "open"; kinds = ["gate", "curtain"]; }
  else if (/\bclose\b|\bshut\b/.test(clause)) { op = "close"; kinds = ["gate", "curtain"]; }
  else if (n !== undefined && /\b(ac|aircon|air condition\w*|temp\w*|cool|degrees?)\b|°/.test(clause)) { op = "set_temp"; kinds = ["ac"]; }
  else if (n !== undefined && /\b(dim|brightness|set|lights?|%|percent)\b|%/.test(clause)) { op = "set_level"; kinds = ["dimmer", "curtain"]; }
  else if (/\bdim\b/.test(clause)) { op = "set_level"; kinds = ["dimmer"]; }
  else if (/\b(turn|switch|put|power)\s+(it\s+|them\s+)?on\b|\bon\b$|\bon (the|my)\b|\b(lights?|tv|fan|ac) on\b/.test(clause)) op = "on";
  else if (/\b(turn|switch|put|power|shut)\s+(it\s+|them\s+)?off\b|\boff\b/.test(clause)) op = "off";
  if (!op) return null;

  const ds = target(clause, devices, kinds);
  if (!ds?.length) return null;
  const value = op === "set_level" ? (n ?? 30) : op === "set_temp" ? n : undefined;
  return ds.map((d) => ({ deviceId: d.id, op, ...(value !== undefined ? { value } : {}) }));
}

const SCENES: { re: RegExp; name: string; build: (ds: Device[]) => Action[] }[] = [
  {
    re: /^(good ?night|goodnight rudi|night mode|bedtime|im going to bed)\b/, name: "Good night",
    build: (ds) => [
      ...ds.filter((d) => ["light", "dimmer", "tv", "plug"].includes(d.kind) && d.room !== "Bedroom").map((d) => ({ deviceId: d.id, op: "off" as Op })),
      ...ds.filter((d) => d.kind === "lock").map((d) => ({ deviceId: d.id, op: "lock" as Op })),
      ...ds.filter((d) => d.kind === "alarm").map((d) => ({ deviceId: d.id, op: "arm" as Op })),
    ],
  },
  {
    re: /^(im leaving|i am leaving|leaving( now)?|im out|heading out|away mode|lock up)\b/, name: "Leaving",
    build: (ds) => [
      ...ds.filter((d) => ["light", "dimmer", "tv", "plug", "fan", "ac", "switch"].includes(d.kind)).map((d) => ({ deviceId: d.id, op: "off" as Op })),
      ...ds.filter((d) => d.kind === "lock").map((d) => ({ deviceId: d.id, op: "lock" as Op })),
      ...ds.filter((d) => d.kind === "alarm").map((d) => ({ deviceId: d.id, op: "arm" as Op })),
    ],
  },
  {
    re: /^(im home|i am home|im back|home mode)\b/, name: "I'm home",
    build: (ds) => [
      ...ds.filter((d) => d.kind === "alarm").map((d) => ({ deviceId: d.id, op: "disarm" as Op })),
      ...ds.filter((d) => LIGHTISH.has(d.kind) && (d.room === "Living room" || d.room === "Entry")).map((d) => ({ deviceId: d.id, op: "on" as Op })),
    ],
  },
];

export function parseRules(text: string, devices: Device[]): Parsed | null {
  const t = norm(text).replace(/^(hey |hi |hello |ok )?rudi[ ,]*/, "").replace(/\b(please|pls|abeg|kindly|now|for me|thanks|thank you)\b/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return { kind: "help" };
  if (/^(help|what can you do|commands|menu|\?)$/.test(t)) return { kind: "help" };

  for (const s of SCENES) if (s.re.test(t)) {
    const actions = s.build(devices.filter((d) => d.enabled));
    return actions.length ? { kind: "actions", actions, scene: s.name } : null;
  }

  if (/^(status|whats on|what is on|hows the house|how is the house|home status|everything ok)\b/.test(t)) return { kind: "status", devices };
  const q = t.match(/^(is|are|did i (leave|lock)|whats the|what is the)\b(.*)$/);
  if (q) {
    const ds = target(t, devices);
    return ds?.length ? { kind: "status", devices: ds } : null;
  }

  const clauses = t.split(/\s*(?:,|\band then\b|\bthen\b|\band\b|\balso\b)\s*/).filter(Boolean);
  const out: Action[] = [];
  let lastOp: string | null = null;
  for (const c of clauses) {
    let acts = clauseActions(c, devices);
    // "turn off the kitchen and the bedroom lights": the second clause borrows the first verb
    if (!acts && lastOp) acts = clauseActions(`${lastOp} ${c}${/light|lamp/.test(c) ? "" : " lights"}`, devices);
    if (!acts) return null;
    lastOp = acts[0].op === "on" ? "turn on" : acts[0].op === "off" ? "turn off" : acts[0].op;
    out.push(...acts);
  }
  return out.length ? { kind: "actions", actions: out } : null;
}

export const isYes = (t: string) => /^(y|ye|yes|yeah|yep|yup|ok|okay|confirm|confirmed|go ahead|do it|sure|yes please|correct|1)\b/.test(norm(t));
export const isNo = (t: string) => /^(n|no|nope|cancel|stop|dont|do not|never mind|nevermind|2)\b/.test(norm(t));
