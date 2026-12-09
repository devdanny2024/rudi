import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./config.js";

export type Mail = { to: string; subject: string; text: string };

/** Captured instead of sent when a test (or the dev server) asks for it. */
export const outbox: Mail[] = [];
let capture = false;
export const captureMail = (on: boolean) => { capture = on; outbox.length = 0; };

let transport: Transporter | undefined;
function smtp() {
  const port = Number(env("SMTP_PORT", "587"));
  const secure = env("SMTP_SECURE") ? env("SMTP_SECURE") === "true" : port === 465;
  return (transport ??= nodemailer.createTransport({
    host: env("SMTP_HOST"), port, secure,
    requireTLS: !secure && env("SMTP_INSECURE") !== "true",
    ignoreTLS: env("SMTP_INSECURE") === "true",
    auth: env("SMTP_USER") ? { user: env("SMTP_USER"), pass: env("SMTP_PASS") } : undefined,
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  }));
}

/** SMTP when configured (port 587 STARTTLS; many hosts block 25/465), otherwise printed to the log. Never throws. */
export async function sendMail(m: Mail): Promise<boolean> {
  if (capture) { outbox.push(m); return true; }
  if (!env("SMTP_HOST")) {
    console.log(`\n[mail:not-configured] to=${m.to}\nsubject: ${m.subject}\n${m.text}\n`);
    return false;
  }
  try {
    await smtp().sendMail({ from: env("MAIL_FROM", env("SMTP_USER")), to: m.to, subject: m.subject, text: m.text });
    return true;
  } catch (e) {
    console.error("[mail] send failed", String(e));
    return false;
  }
}
