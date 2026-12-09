import type { Hono } from "hono";
import { adminUserRoutes, authRoutes, createApp, createScheduler, now, safeEqual, type AppEnv, type DB } from "@platform/core";
import { createVirtualHome, homesFor } from "./homes.js";
import { simProvider, type Providers, type TuyaProvider } from "./devices.js";
import { HubManager } from "./hub.js";
import { grant, topUpMonthly, WELCOME_CREDITS } from "./credits.js";
import { channelMessenger, seen, type Messenger, type TelegramClient, type WhatsAppClient } from "./channels.js";
import { inbound } from "./inbound.js";
import { registerRoutes } from "./routes.js";
import { staysTick, type RudiCtx } from "./stays.js";
import type { Llm } from "./brain/claude.js";
import { getHome } from "./homes.js";
import { growthImapJob, growthOutreachJob, growthRoutes } from "./growth/index.js";
import { authMiddleware } from "@platform/core";

export type BuildOpts = {
  db: DB; llm?: Llm; tuya?: TuyaProvider; telegram?: TelegramClient; whatsapp?: WhatsAppClient;
  telegramSecret?: string; messenger?: Messenger; hubTimeoutMs?: number;
};

export function buildRudi(o: BuildOpts) {
  const app = createApp();
  const { db } = o;
  const hub = new HubManager(db, o.hubTimeoutMs);
  const providers: Providers = { sim: simProvider, hub, ...(o.tuya ? { tuya: o.tuya } : {}) };
  const messenger = o.messenger ?? channelMessenger({ telegram: o.telegram, whatsapp: o.whatsapp });
  const ctx: RudiCtx = { db, providers, llm: o.llm, messenger };

  authRoutes(app, db, {
    appName: "Rudi",
    // Every account starts with a virtual home and some AI credits, so the whole product can be tried before installation.
    onSignup: (_db, user) => {
      createVirtualHome(db, user.id);
      grant(db, user.id, WELCOME_CREDITS(), `welcome:${user.id}`, "welcome");
    },
  });
  adminUserRoutes(app, db);
  registerRoutes(app, { ...ctx, hub, tuya: o.tuya });
  registerWebhooks(app, ctx, o);
  growthRoutes(app, db, authMiddleware(db));

  const scheduler = createScheduler([
    growthOutreachJob(db),
    growthImapJob(db),
    { name: "stays", everyMs: 60_000, run: () => staysTick(ctx) },
    {
      name: "housekeeping", everyMs: 3600_000,
      run: () => {
        for (const h of db.prepare("select id from homes where monthly_credits > 0").all() as { id: string }[]) topUpMonthly(db, getHome(db, h.id)!);
        db.prepare("update pending_actions set status = 'expired' where status = 'waiting' and expires_at < ?").run(now());
        db.prepare("delete from inbound_seen where at < ?").run(now() - 3 * 86_400_000);
        db.prepare("delete from link_codes where expires_at < ?").run(now() - 86_400_000);
        db.prepare("delete from sessions where expires_at < ?").run(now());
        // Conversations are kept for 180 days.
        db.prepare("delete from messages where at < ?").run(now() - 180 * 86_400_000);
      },
    },
  ]);
  return { app, scheduler, hub, ctx, homesFor: (u: string) => homesFor(db, u) };
}

function registerWebhooks(app: Hono<AppEnv>, ctx: RudiCtx, o: BuildOpts) {
  const { db } = ctx;

  // Telegram: https://core.telegram.org/bots/api#setwebhook (secret_token comes back in this header).
  app.post("/channels/telegram", async (c) => {
    if (!o.telegram || !o.telegramSecret) return c.json({ ok: false }, 404);
    if (!safeEqual(c.req.header("x-telegram-bot-api-secret-token") ?? "", o.telegramSecret)) return c.json({ ok: false }, 401);
    const u = (await c.req.json().catch(() => ({}))) as { update_id?: number; message?: { message_id: number; chat: { id: number; type: string }; from?: { first_name?: string; username?: string }; text?: string } };
    const m = u.message;
    if (!m?.text || m.chat.type !== "private") return c.json({ ok: true });
    if (seen(db, "telegram", String(u.update_id ?? `${m.chat.id}:${m.message_id}`))) return c.json({ ok: true });
    const display = m.from?.username ? `@${m.from.username}` : m.from?.first_name ?? null;
    try {
      const reply = await inbound(ctx, "telegram", String(m.chat.id), display, m.text);
      await ctx.messenger.send("telegram", String(m.chat.id), reply);
    } catch (e) { console.error("[rudi] telegram update failed", e); }
    return c.json({ ok: true });
  });

  // WhatsApp Cloud API: verification handshake, then signed message webhooks.
  app.get("/channels/whatsapp", (c) => {
    if (!o.whatsapp) return c.text("not configured", 404);
    const q = c.req.query();
    if (q["hub.mode"] === "subscribe" && safeEqual(q["hub.verify_token"] ?? "", o.whatsapp.c.verifyToken)) return c.text(q["hub.challenge"] ?? "");
    return c.text("forbidden", 403);
  });
  app.post("/channels/whatsapp", async (c) => {
    if (!o.whatsapp) return c.json({ ok: false }, 404);
    const raw = await c.req.text();
    if (!o.whatsapp.verifySignature(raw, c.req.header("x-hub-signature-256"))) return c.json({ ok: false }, 401);
    let payload: any;
    try { payload = JSON.parse(raw); } catch { return c.json({ ok: true }); }
    for (const entry of payload.entry ?? []) for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      const names = new Map<string, string>((v.contacts ?? []).map((ct: any) => [ct.wa_id, ct.profile?.name]));
      for (const m of v.messages ?? []) {
        const text = m.type === "text" ? m.text?.body : m.type === "button" ? m.button?.text : m.type === "interactive" ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title) : null;
        if (!text || seen(db, "whatsapp", m.id)) continue;
        try {
          const reply = await inbound(ctx, "whatsapp", m.from, names.get(m.from) ?? null, text);
          await ctx.messenger.send("whatsapp", m.from, reply);
        } catch (e) { console.error("[rudi] whatsapp message failed", e); }
      }
    }
    return c.json({ ok: true });
  });
}
