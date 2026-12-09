# Rudi API

Text your home. Live at https://rudi-api.167-233-26-153.sslip.io (PM2 `rudi-api`, port 4460 on vps-wanzami).
Console: https://rudi-home-console.vercel.app (also at https://rudi-landing.vercel.app/app/).

## What it does
- **Accounts and homes.** Signing up creates a virtual home (12 simulated devices) and 50 welcome credits, so everything can be tried before installation.
- **Brain.** A free rule engine understands everyday commands instantly ("kitchen lights off", "AC to 22", "good night"). Anything looser goes to Claude (`claude-opus-5-5` by default, `RUDI_MODEL` to change). Claude can only propose actions through a strict tool; the engine validates every one.
- **Trust rule (in code).** Locks, gates and alarms always wait for a "yes", whether the request came from rules, Claude, chat or a console tap.
- **Credits.** Ledger asset `RCR`. Rules are free; AI turns cost `ceil(Claude cost × RUDI_MARKUP ÷ RUDI_CREDIT_USD)` (internal, never shown publicly). Monthly allowances per home; staff can grant more.
- **Channels.** Web chat in the console, Telegram bot webhook and WhatsApp Cloud API webhook. A chat links to an account by sending the `RUDI-XXX-XXX` code from Connections.
- **Short-lets.** Bookings with a `STAY-XXXX` join code and a time-limited door code. Guests check in ("I'm here") and out ("check out") by text, and the check-out time passing does it automatically. On check-out, everything turns off, the door locks, the guest's code ends and the cleaner gets a code. The cleaner texts "start" and "done", and the owner hears at each step. Late cleaning gets an alert.
- **Devices.** `sim` (virtual), `hub` (Rudi Local: Home Assistant plus the agent in `hub/`, which dials out over a WebSocket) and `tuya` (Tuya Cloud).

## Run and test
```
npm run dev -w @platform/rudi-api        # :4460
npm test -w @platform/rudi-api           # end to end, with fakes for Claude, Telegram, WhatsApp, Tuya and Home Assistant
./deploy/deploy-rudi.sh                  # Rudi only; never restarts other apps on the box
```

## Switching integrations on
Fill in `/root/platform/rudi/.env` on the server, then run `pm2 startOrReload /root/platform/rudi.config.cjs --update-env`.

| What | Variables | Where to get it |
|---|---|---|
| Claude | `ANTHROPIC_API_KEY` (optional `ANTHROPIC_BASE_URL` for the Hephaestus gateway, `RUDI_MODEL`, `RUDI_FALLBACKS=off`) | console.anthropic.com → API keys |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` (secret is pre-generated; webhook sets itself) | @BotFather → /newbot |
| WhatsApp | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_DISPLAY_NUMBER`, `WHATSAPP_NOTICE_TEMPLATE` (verify token pre-generated) | developers.facebook.com app with the WhatsApp product. Webhook `…/channels/whatsapp`, subscribe to `messages` |
| Tuya | `TUYA_ACCESS_ID`, `TUYA_ACCESS_SECRET`, `TUYA_BASE_URL` | iot.tuya.com cloud project |
| Email | `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | any SMTP (Resend, Brevo, Zoho) |

## Rudi Local (per home)
Raspberry Pi 4/5 or mini PC running Home Assistant OS, with a Zigbee dongle. Copy `hub/` onto it, `npm install`, fill `.env` (see `.env.example`: `RUDI_HUB_TOKEN` comes from Connections → Pair a hub, `HA_TOKEN` is a Home Assistant long-lived token), then `npm start` (or run it as a systemd service). Keypad codes for short-let locks need `HA_SET_CODE_SERVICE` (for example `zwave_js.set_lock_usercode`).

## Known limits
- The Tuya adapter is built from Tuya's documentation and tested against a fake only. Verify it with a real project.
- Buying credits (Flutterwave) is not wired yet. Credits come from the welcome grant, monthly allowances or staff grants.
- Until SMTP is set, email verification codes are written to the server log instead of being sent.
