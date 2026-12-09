import { hmac, now, notify, safeEqual, type DB } from "@platform/core";

/** Sends a text to someone on a chat channel. Webchat replies go back in the HTTP response instead. */
export interface Messenger { send(channel: string, externalId: string, text: string): Promise<boolean> }

export type TelegramConfig = { token: string; base?: string; fetch?: typeof fetch };
export type WhatsAppConfig = { token: string; phoneNumberId: string; appSecret: string; verifyToken: string; base?: string; noticeTemplate?: string; templateLang?: string; fetch?: typeof fetch };

export class TelegramClient {
  constructor(private c: TelegramConfig) {}
  private url(method: string) { return `${this.c.base ?? "https://api.telegram.org"}/bot${this.c.token}/${method}`; }
  async call(method: string, payload: unknown) {
    const res = await (this.c.fetch ?? fetch)(this.url(method), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
    if (!data.ok) throw new Error(`telegram ${method}: ${data.description ?? res.status}`);
    return data.result;
  }
  send(chatId: string, text: string) { return this.call("sendMessage", { chat_id: chatId, text }); }
  /** Point Telegram at our webhook; Telegram echoes `secret` in X-Telegram-Bot-Api-Secret-Token on every update. */
  setWebhook(url: string, secret: string) { return this.call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: false }); }
}

export class WhatsAppClient {
  constructor(public c: WhatsAppConfig) {}
  private async post(payload: unknown) {
    const res = await (this.c.fetch ?? fetch)(`${this.c.base ?? "https://graph.facebook.com/v21.0"}/${this.c.phoneNumberId}/messages`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.c.token}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: { code?: number; message?: string } };
    if (!res.ok || data.error) throw Object.assign(new Error(`whatsapp: ${data.error?.message ?? res.status}`), { code: data.error?.code });
    return data;
  }
  /**
   * WhatsApp only allows free-form texts within 24 hours of the person's last message. Outside that window (error 131047)
   * a pre-approved template is needed: WHATSAPP_NOTICE_TEMPLATE, with one body parameter that carries our text.
   */
  async send(to: string, text: string) {
    try {
      return await this.post({ messaging_product: "whatsapp", to, type: "text", text: { body: text } });
    } catch (e) {
      if ((e as { code?: number }).code !== 131047 || !this.c.noticeTemplate) throw e;
      return this.post({
        messaging_product: "whatsapp", to, type: "template",
        template: { name: this.c.noticeTemplate, language: { code: this.c.templateLang ?? "en" }, components: [{ type: "body", parameters: [{ type: "text", text: text.slice(0, 1000) }] }] },
      });
    }
  }
  verifySignature(raw: string, header: string | undefined) {
    if (!header?.startsWith("sha256=")) return false;
    return safeEqual(header.slice(7), hmac(this.c.appSecret, raw));
  }
}

export function channelMessenger(o: { telegram?: TelegramClient; whatsapp?: WhatsAppClient }): Messenger {
  return {
    async send(channel, externalId, text) {
      try {
        if (channel === "telegram" && o.telegram) { await o.telegram.send(externalId, text); return true; }
        if (channel === "whatsapp" && o.whatsapp) { await o.whatsapp.send(externalId, text); return true; }
      } catch (e) { console.error(`[rudi] ${channel} send failed`, String(e)); }
      return false;
    },
  };
}

/** Tests and local development: keeps what would have been sent. */
export class MemoryMessenger implements Messenger {
  sent: { channel: string; to: string; text: string }[] = [];
  async send(channel: string, to: string, text: string) { this.sent.push({ channel, to, text }); return true; }
  to(to: string) { return this.sent.filter((m) => m.to === to).map((m) => m.text); }
}

export type Link = { id: string; channel: string; external_id: string; display: string | null; user_id: string | null; booking_id: string | null; cleaner_id: string | null; home_id: string | null };

export const findLink = (db: DB, channel: string, externalId: string) =>
  db.prepare("select * from channel_links where channel = ? and external_id = ?").get(channel, externalId) as Link | undefined;

/** Tell a person on every chat they've linked (and in the console's notification list for Rudi users). */
export async function tell(db: DB, m: Messenger, who: { userId?: string; bookingId?: string; cleanerId?: string }, text: string, title?: string) {
  const col = who.userId ? "user_id" : who.bookingId ? "booking_id" : "cleaner_id";
  const id = who.userId ?? who.bookingId ?? who.cleanerId;
  const links = db.prepare(`select channel, external_id from channel_links where ${col} = ?`).all(id) as { channel: string; external_id: string }[];
  if (who.userId) notify(db, who.userId, "rudi", title ?? text.slice(0, 80), text);
  let sent = 0;
  for (const l of links) if (await m.send(l.channel, l.external_id, text)) sent++;
  // A cleaner who hasn't messaged Rudi yet can still be reached on WhatsApp by the phone the owner entered.
  if (!sent && who.cleanerId) {
    const c = db.prepare("select phone from cleaners where id = ?").get(who.cleanerId) as { phone: string | null } | undefined;
    if (c?.phone && (await m.send("whatsapp", c.phone.replace(/\D/g, ""), text))) sent++;
  }
  return sent;
}

export function seen(db: DB, channel: string, messageId: string) {
  const r = db.prepare("insert or ignore into inbound_seen (channel, message_id, at) values (?, ?, ?)").run(channel, messageId, now());
  return r.changes === 0;
}
