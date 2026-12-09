import { now, randomId, type DB } from "@platform/core";
import { devicesOf, type Home } from "../homes.js";
import { runActions, type ActionResult, type Providers } from "../devices.js";
import { cap, describeAction, describeState, list, needsConfirmation, pastTense, validateAction, type Action, type Device } from "../model.js";
import { costMicros, creditBalance, creditsFor, spend, type Usage } from "../credits.js";
import { isNo, isYes, parseRules } from "./rules.js";
import { systemPrompt, toActions, TOOLS, type Llm, type ProposedAction } from "./claude.js";

export type Ctx = { db: DB; providers: Providers; llm?: Llm; clock?: () => number };

/** Who is talking. Guests and cleaners get a narrower set of devices and no AI spend beyond the owner's credits. */
export type Actor = {
  id: string;            // usr_x | guest:bkg_x | cleaner:cln_x
  name: string;
  /** Devices this person may control (default: all). */
  allow?: (d: Device) => boolean;
};

export type Turn = { reply: string; results: ActionResult[]; pending?: { id: string; prompt: string }; engine: "rules" | "claude" | "confirm" | "none" };

const CONFIRM_MS = 2 * 60_000;
const HELP = "Try things like \"kitchen lights off\", \"set the AC to 22\", \"dim the bedroom to 30%\", \"lock the front door\", \"good night\" or \"status\".";

export function logMessage(db: DB, homeId: string, actor: string, channel: string, direction: "in" | "out", text: string) {
  db.prepare("insert into messages (home_id, actor, channel, direction, text, at) values (?, ?, ?, ?, ?, ?)").run(homeId, actor, channel, direction, text.slice(0, 4000), now());
}

export async function handleMessage(ctx: Ctx, p: { home: Home; actor: Actor; channel: string; text: string }): Promise<Turn> {
  const { db } = ctx;
  const clock = ctx.clock ?? now;
  const text = p.text.trim().slice(0, 1000);
  const history = recentHistory(db, p.home.id, p.actor.id);
  logMessage(db, p.home.id, p.actor.id, p.channel, "in", text);
  const devices = devicesOf(db, p.home.id).filter((d) => !p.actor.allow || p.actor.allow(d));

  const turn = await decide(ctx, p, text, devices, history, clock());
  logMessage(db, p.home.id, "rudi", p.channel, "out", turn.reply);
  return turn;
}

async function decide(ctx: Ctx, p: { home: Home; actor: Actor; channel: string }, text: string, devices: Device[], history: { role: "user" | "assistant"; content: string }[], at: number): Promise<Turn> {
  const { db } = ctx;

  // 1. A security action waiting for this person's answer.
  const waiting = db.prepare("select id, actions, prompt, expires_at from pending_actions where home_id = ? and actor = ? and status = 'waiting' order by created_at desc limit 1")
    .get(p.home.id, p.actor.id) as { id: string; actions: string; prompt: string; expires_at: number } | undefined;
  if (waiting) {
    if (waiting.expires_at < at) db.prepare("update pending_actions set status = 'expired' where id = ?").run(waiting.id);
    else if (isYes(text)) {
      db.prepare("update pending_actions set status = 'confirmed' where id = ?").run(waiting.id);
      const allowed = (JSON.parse(waiting.actions) as Action[]).filter((a) => devices.some((d) => d.id === a.deviceId));
      const results = await runActions(db, ctx.providers, allowed);
      return { reply: summarize(results), results, engine: "confirm" };
    } else if (isNo(text)) {
      db.prepare("update pending_actions set status = 'cancelled' where id = ?").run(waiting.id);
      return { reply: "Okay, I've left it as it is.", results: [], engine: "confirm" };
    } else db.prepare("update pending_actions set status = 'superseded' where id = ?").run(waiting.id);
  } else if (isYes(text) && text.length < 12) {
    const expired = db.prepare("select 1 from pending_actions where home_id = ? and actor = ? and status = 'expired' and expires_at > ?").get(p.home.id, p.actor.id, at - 10 * 60_000);
    if (expired) return { reply: "That request timed out, so I didn't do it. Ask again and I'll check with you.", results: [], engine: "confirm" };
  }

  // 2. Rules: instant and free.
  const parsed = parseRules(text, devices);
  if (parsed?.kind === "help") return { reply: `Hi ${p.actor.name.split(" ")[0]}. ${HELP}`, results: [], engine: "rules" };
  if (parsed?.kind === "status") return { reply: statusLine(parsed.devices), results: [], engine: "rules" };
  if (parsed?.kind === "actions") {
    const t = await act(ctx, p, parsed.actions, devices, at);
    record(db, p.home, p.actor.id, "rules", null, null, 0);
    return { ...t, reply: parsed.scene && t.results.length ? `${parsed.scene}. ${t.reply}` : t.reply, engine: "rules" };
  }

  // 3. Claude, when configured and the owner has credits.
  if (!ctx.llm) return { reply: `I didn't catch that. ${HELP}`, results: [], engine: "none" };
  if (creditBalance(db, p.home.ownerId) <= 0) return { reply: `You're out of AI credits for now, so I can only follow simple commands. ${HELP}`, results: [], engine: "none" };
  return askClaude(ctx, p, text, devices, history, at);
}

/** Validate, run the safe ones, hold the security ones. */
async function act(ctx: Ctx, p: { home: Home; actor: Actor }, actions: Action[], devices: Device[], at: number): Promise<Omit<Turn, "engine">> {
  const byId = new Map(devices.map((d) => [d.id, d]));
  const problems: string[] = [];
  const safe: Action[] = [], held: Action[] = [];
  for (const a of actions) {
    const d = byId.get(a.deviceId);
    if (!d) { problems.push("I can't reach that device from here."); continue; }
    const err = validateAction(d, a);
    if (err) { problems.push(err); continue; }
    if (sameAsNow(d, a)) continue;
    (needsConfirmation(d.kind) ? held : safe).push(a);
  }
  const results = await runActions(ctx.db, ctx.providers, safe);
  let pending: Turn["pending"];
  const parts: string[] = [];
  if (results.length) parts.push(summarize(results));
  if (held.length) {
    const prompt = `${cap(list(held.map((a) => describeAction(byId.get(a.deviceId)!, a))))}? Reply yes to confirm.`;
    const id = randomId("pnd");
    ctx.db.prepare("insert into pending_actions (id, home_id, actor, actions, prompt, expires_at, created_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(id, p.home.id, p.actor.id, JSON.stringify(held), prompt, at + CONFIRM_MS, at);
    pending = { id, prompt };
    parts.push(prompt);
  }
  if (problems.length) parts.push(...new Set(problems));
  if (!parts.length) parts.push(actions.length ? "That's already the case." : "Nothing to change.");
  return { reply: parts.join(" "), results, pending };
}

function sameAsNow(d: Device, a: Action) {
  const s = d.state;
  if (a.op === "off" && s.on === false) return true;
  if (a.op === "on" && s.on === true && d.kind !== "dimmer") return true;
  return (a.op === "lock" && s.locked === true) || (a.op === "unlock" && s.locked === false) || (a.op === "arm" && s.armed === true) || (a.op === "disarm" && s.armed === false);
}

function summarize(results: ActionResult[]) {
  const ok = results.filter((r) => r.ok), bad = results.filter((r) => !r.ok);
  const out: string[] = [];
  if (ok.length) out.push(`Done: ${list(ok.map((r) => pastTense(r.device, r.action)))}.`);
  for (const r of bad) out.push(r.error ?? `${r.device.name} didn't respond.`);
  return out.join(" ");
}

function statusLine(devices: Device[]) {
  if (!devices.length) return "No devices are connected yet.";
  const interesting = devices.length > 6 ? devices.filter((d) => d.state.on || ["lock", "alarm", "gate"].includes(d.kind) || !d.online) : devices;
  return interesting.map((d) => `${d.name}: ${describeState(d)}`).join(". ") + (devices.length > 6 ? ". Everything else is off." : ".");
}

function recentHistory(db: DB, homeId: string, actor: string) {
  const rows = db.prepare("select actor, text from messages where home_id = ? and (actor = ? or actor = 'rudi') and at > ? order by id desc limit 8").all(homeId, actor, now() - 30 * 60_000) as { actor: string; text: string }[];
  const out = rows.reverse().map((r) => ({ role: (r.actor === "rudi" ? "assistant" : "user") as "user" | "assistant", content: r.text }));
  while (out.length && out[0].role === "assistant") out.shift(); // must start with the person
  return out;
}

function record(db: DB, home: Home, actor: string, engine: string, model: string | null, u: Usage | null, credits: number, cost = 0) {
  return Number(db.prepare("insert into usage (home_id, actor, engine, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd_micros, credits, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(home.id, actor, engine, model, u?.input_tokens ?? 0, u?.output_tokens ?? 0, u?.cache_read_input_tokens ?? 0, u?.cache_creation_input_tokens ?? 0, cost, credits, now()).lastInsertRowid);
}

async function askClaude(ctx: Ctx, p: { home: Home; actor: Actor }, text: string, devices: Device[], history: { role: "user" | "assistant"; content: string }[], at: number): Promise<Turn> {
  const llm = ctx.llm!;
  const who = p.actor.id.startsWith("guest:") ? `${p.actor.name}, a guest staying here` : p.actor.id.startsWith("cleaner:") ? `${p.actor.name}, the cleaner` : p.actor.name;
  const messages: any[] = [...history, { role: "user", content: text }];
  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const results: ActionResult[] = [];
  let pending: Turn["pending"];
  let reply = "";
  let modelUsed = llm.model;

  for (let i = 0; i < 4; i++) {
    let res;
    try {
      res = await llm.create({
        max_tokens: 1024,
        system: [{ type: "text", text: systemPrompt(p.home, devices, who), cache_control: { type: "ephemeral" } }],
        tools: TOOLS, tool_choice: { type: "auto" },
        output_config: { effort: "low" },
        messages,
      });
    } catch (e) {
      console.error("[rudi] claude error", String(e));
      reply = reply || `I couldn't think that one through just now. ${HELP}`;
      break;
    }
    if (res.model) modelUsed = res.model;
    usage.input_tokens += res.usage.input_tokens; usage.output_tokens += res.usage.output_tokens;
    usage.cache_read_input_tokens! += res.usage.cache_read_input_tokens ?? 0; usage.cache_creation_input_tokens! += res.usage.cache_creation_input_tokens ?? 0;
    if (res.stop_reason === "refusal") { reply = "I can't help with that one."; break; }
    const texts = res.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
    const calls = res.content.filter((b) => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || !calls.length) { reply = texts; break; }

    messages.push({ role: "assistant", content: res.content });
    const toolResults = [];
    for (const call of calls) {
      const raw = (call.input?.actions ?? []) as ProposedAction[];
      const { actions, unknown } = toActions(raw, devices);
      const t = await act(ctx, p, actions, devices, at);
      results.push(...t.results);
      if (t.pending) pending = t.pending;
      // refresh states so a follow-up call sees what changed
      for (const r of t.results) if (r.ok && r.state) { const d = devices.find((x) => x.id === r.device.id); if (d) d.state = r.state; }
      toolResults.push({
        type: "tool_result", tool_use_id: call.id,
        content: JSON.stringify({
          done: t.results.filter((r) => r.ok).map((r) => pastTense(r.device, r.action)),
          failed: t.results.filter((r) => !r.ok).map((r) => r.error),
          waiting_for_confirmation: t.pending ? t.pending.prompt : null,
          note: t.pending ? "Rudi asks the person to confirm the security actions itself. Mention only what was done; do not ask for confirmation yourself." : undefined,
          unknown_device_ids: unknown || undefined,
          other: t.results.length || t.pending ? undefined : t.reply,
        }),
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  const cost = costMicros(modelUsed, usage);
  const credits = creditsFor(cost);
  const id = record(ctx.db, p.home, p.actor.id, "claude", modelUsed, usage, credits, cost);
  spend(ctx.db, p.home.ownerId, credits, `usage:${id}`);

  if (!reply) reply = results.length ? summarize(results) : pending ? "" : "Okay.";
  if (pending) reply = `${reply} ${pending.prompt}`.trim();
  return { reply, results, pending, engine: "claude" };
}
