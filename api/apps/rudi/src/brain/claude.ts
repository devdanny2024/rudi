import Anthropic from "@anthropic-ai/sdk";
import { describeState, type Action, type Device } from "../model.js";
import type { Usage } from "../credits.js";

/**
 * Claude handles what the rule engine can't: loose phrasing, several things at once, questions about the home.
 * Claude only PROPOSES actions through the `control_devices` tool; the engine validates every one against the home's
 * real devices, runs the safe ones, and holds locks, gates and alarms for a "yes" (enforced in code, not in this prompt).
 */
export type LlmMessage = { stop_reason: string | null; content: any[]; usage: Usage; model?: string };
export interface Llm { readonly model: string; create(params: Record<string, unknown>): Promise<LlmMessage> }

export function anthropicLlm(o: { apiKey: string; baseURL?: string; model: string; fallbacks: boolean }): Llm {
  const client = new Anthropic({ apiKey: o.apiKey, ...(o.baseURL ? { baseURL: o.baseURL } : {}), maxRetries: 2, timeout: 30_000 });
  return {
    model: o.model,
    async create(params) {
      // Server-side fallbacks: if the model is overloaded, Anthropic retries on a default fallback model for us.
      // Switch off with RUDI_FALLBACKS=off (e.g. when going through a gateway that doesn't pass the beta through).
      const req = { model: o.model, ...params, ...(o.fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}) };
      return (await client.beta.messages.create(req as never)) as unknown as LlmMessage;
    },
  };
}

export const TOOLS = [
  {
    name: "control_devices",
    description: "Change one or more devices in this home. Use the device ids from the device list exactly. Locks, gates and alarms are confirmed with the person by Rudi itself after you call this.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["actions"],
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["device_id", "op"],
            properties: {
              device_id: { type: "string" },
              op: { type: "string", enum: ["on", "off", "set_level", "set_temp", "lock", "unlock", "arm", "disarm", "open", "close"] },
              value: { type: "integer", description: "Brightness or curtain percent 0-100 for set_level; degrees 16-30 for set_temp." },
            },
          },
        },
      },
    },
  },
] as const;

export function systemPrompt(home: { name: string; kind: string }, devices: Device[], who: string) {
  const lines = devices.map((d) => `- ${d.id} | ${d.name} | ${d.kind} | ${d.room ?? "no room"} | ${describeState(d)}${d.aliases.length ? ` | also called: ${d.aliases.join(", ")}` : ""}`);
  return [
    `You are Rudi, the assistant people text to run their ${home.kind === "unit" ? "short-let apartment" : "home"} ("${home.name}") in Nigeria.`,
    `You are talking to ${who}. Replies go to a chat app: one to three short sentences, plain text, no markdown, no emoji, warm and direct. Nigerian English and Pidgin are welcome; answer in the language you were written to.`,
    `Devices (id | name | kind | room | state):`,
    ...lines,
    `When the person wants something changed, call control_devices with the exact ids. Never invent devices. If it isn't clear which device they mean, ask one short question instead of guessing.`,
    `Locks, gates and alarms: call the tool as normal; Rudi will ask the person to confirm. Don't claim those are done until a result says so.`,
    `You can't control cameras or sensors, buy anything, or change accounts or codes. Questions outside the home: answer briefly if harmless, and steer back.`,
  ].join("\n");
}

export type ProposedAction = { device_id: string; op: string; value?: number };

/** Turn the model's proposed actions into engine actions (unknown ids are dropped and reported). */
export function toActions(raw: ProposedAction[], devices: Device[]): { actions: Action[]; unknown: number } {
  const ids = new Set(devices.map((d) => d.id));
  const actions = raw.filter((a) => ids.has(a.device_id)).map((a) => ({ deviceId: a.device_id, op: a.op as Action["op"], ...(a.value !== undefined ? { value: a.value } : {}) }));
  return { actions, unknown: raw.length - actions.length };
}
