import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { coreMigrations, env, ensureAdmin, envInt, isProd, migrate, openDb } from "@platform/core";
import { buildRudi } from "./app.js";
import { rudiMigrations } from "./migrations.js";
import { growthMigrations } from "./growth/index.js";
import { anthropicLlm } from "./brain/claude.js";
import { TuyaProvider } from "./devices.js";
import { TelegramClient, WhatsAppClient } from "./channels.js";

const port = envInt("PORT", 4460);
const db = openDb(env("DATABASE_PATH", "data/rudi.db"));
migrate(db, [...coreMigrations, ...rudiMigrations, ...growthMigrations]);

if (isProd() && !env("ADMIN_EMAIL")) throw new Error("ADMIN_EMAIL is required in production");
if (env("ADMIN_EMAIL")) {
  const r = ensureAdmin(db, env("ADMIN_EMAIL"), env("ADMIN_PASSWORD") || undefined);
  if (r.generatedPassword) console.log(`\n[admin] created ${env("ADMIN_EMAIL")} with password ${r.generatedPassword}  (shown once; change it)\n`);
}

// Each integration switches on when its keys are present. Nothing here is required to run the virtual home.
const llm = env("ANTHROPIC_API_KEY")
  ? anthropicLlm({ apiKey: env("ANTHROPIC_API_KEY"), baseURL: env("ANTHROPIC_BASE_URL") || undefined, model: env("RUDI_MODEL", "claude-opus-5-5"), fallbacks: env("RUDI_FALLBACKS") !== "off" })
  : undefined;
const tuya = env("TUYA_ACCESS_ID") && env("TUYA_ACCESS_SECRET")
  ? new TuyaProvider({ accessId: env("TUYA_ACCESS_ID"), accessSecret: env("TUYA_ACCESS_SECRET"), baseUrl: env("TUYA_BASE_URL", "https://openapi.tuyaeu.com") })
  : undefined;
const telegram = env("TELEGRAM_BOT_TOKEN") ? new TelegramClient({ token: env("TELEGRAM_BOT_TOKEN") }) : undefined;
const telegramSecret = env("TELEGRAM_WEBHOOK_SECRET") || undefined;
if (telegram && !telegramSecret) throw new Error("TELEGRAM_WEBHOOK_SECRET is required with TELEGRAM_BOT_TOKEN");
const whatsapp = env("WHATSAPP_TOKEN")
  ? new WhatsAppClient({
      token: env("WHATSAPP_TOKEN"), phoneNumberId: env("WHATSAPP_PHONE_NUMBER_ID"), appSecret: env("WHATSAPP_APP_SECRET"), verifyToken: env("WHATSAPP_VERIFY_TOKEN"),
      noticeTemplate: env("WHATSAPP_NOTICE_TEMPLATE") || undefined, templateLang: env("WHATSAPP_TEMPLATE_LANG", "en"),
    })
  : undefined;
if (whatsapp && (!whatsapp.c.phoneNumberId || !whatsapp.c.appSecret || !whatsapp.c.verifyToken)) throw new Error("WhatsApp needs WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN");

console.log(`Rudi brain: rules${llm ? ` + Claude (${llm.model}${env("RUDI_FALLBACKS") !== "off" ? ", server-side fallbacks on" : ""})` : " only (set ANTHROPIC_API_KEY for Claude)"}`);
console.log(`Channels: web${telegram ? " + Telegram" : ""}${whatsapp ? " + WhatsApp" : ""}. Devices: virtual + Rudi Local${tuya ? " + Tuya" : ""}.`);

const { app, scheduler, hub } = buildRudi({ db, llm, tuya, telegram, telegramSecret, whatsapp });
scheduler.start();

const server = serve({ fetch: app.fetch, port }, () => console.log(`Rudi API on :${port}`));

// Rudi Local hubs dial in here: wss://<api>/hub/connect with "Authorization: Bearer <hub token>".
const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
server.on("upgrade", (req, socket, head) => {
  if (!req.url?.startsWith("/hub/connect")) { socket.destroy(); return; }
  const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, token));
});

if (telegram && env("PUBLIC_URL")) {
  telegram.setWebhook(`${env("PUBLIC_URL").replace(/\/+$/, "")}/channels/telegram`, telegramSecret!)
    .then(() => console.log("Telegram webhook set"))
    .catch((e) => console.error("Telegram webhook not set:", String(e)));
}
