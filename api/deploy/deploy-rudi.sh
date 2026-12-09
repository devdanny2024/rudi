#!/usr/bin/env bash
# Ship the Rudi API to vps-wanzami on its own: native PM2 process "rudi-api" on 4460 behind Wanzami's Caddy.
# Separate release folder (/root/platform/rudi-app) and PM2 file (/root/platform/rudi.config.cjs), so Nexivo, Halvex,
# Sleeve and every other app on the box are never restarted or changed by this script.
#   ./deploy/deploy-rudi.sh            then, once: ./deploy/caddy-add-rudi.sh
# The database and the .env file (/root/platform/rudi/) are never touched by a deploy.
set -euo pipefail

KEY="${SSH_KEY:-$HOME/.ssh/wanzami_vps}"
HOST="${DEPLOY_HOST:-root@167.233.26.153}"
API_URL="${RUDI_API_URL:-https://rudi-api.167-233-26-153.sslip.io}"
ADMIN="${ADMIN_EMAIL:-}"   # only needed for the very first deploy, when the server .env is created
SSHO=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=6)
SSH=(ssh "${SSHO[@]}" "$HOST")

cd "$(dirname "$0")/.."
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT

echo "==> Rudi tests (a failure stops the deploy)"
(cd apps/rudi && npx tsc -p . --noEmit && npx tsx --test test/rudi.test.ts >/dev/null 2>&1) || { echo "Rudi tests or typecheck failed. Nothing was changed."; exit 1; }

echo "==> Packaging source"
tar --no-xattrs --exclude=node_modules --exclude=data --exclude='*.db' --exclude='*.db-*' --exclude='.env*' --exclude=.git \
    -czf "$STAGE/rudi.tgz" package.json package-lock.json tsconfig.base.json packages apps scripts
if tar tzf "$STAGE/rudi.tgz" | grep -E '(^|/)\.env$|\.db(-wal|-shm)?$|leads\.(csv|json)$' >/dev/null; then echo "REFUSING: env, db or leads file in bundle"; exit 1; fi

echo "==> Uploading $(du -h "$STAGE/rudi.tgz" | cut -f1)"
"${SSH[@]}" 'mkdir -p /root/platform/staging'
rsync -e "ssh ${SSHO[*]}" --partial --inplace --timeout=60 "$STAGE/rudi.tgz" "$HOST:/root/platform/staging/rudi.tgz"
[ "$(shasum -a 256 "$STAGE/rudi.tgz" | cut -c1-64)" = "$("${SSH[@]}" 'sha256sum /root/platform/staging/rudi.tgz' | cut -c1-64)" ] || { echo "Checksum mismatch. Nothing was changed."; exit 1; }

echo "==> First-time setup (skipped when already done)"
"${SSH[@]}" API_URL="$API_URL" ADMIN="$ADMIN" bash -s <<'REMOTE'
set -euo pipefail
mkdir -p /root/platform/rudi/data /root/platform/backups
if [ ! -f /root/platform/rudi/.env ]; then
  [ -n "$ADMIN" ] || { echo "First deploy: run with ADMIN_EMAIL=you@example.com"; exit 1; }
  umask 077
  cat > /root/platform/rudi/.env <<ENV
PORT=4460
DATABASE_PATH=/root/platform/rudi/data/rudi.db
DATA_ENCRYPTION_KEY=$(openssl rand -base64 32)
ADMIN_EMAIL=$ADMIN
ADMIN_PASSWORD=$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 20)
CORS_ORIGINS=https://rudi-home-console.vercel.app,https://rudi-landing.vercel.app
PUBLIC_URL=$API_URL
PUBLIC_WS_URL=${API_URL/https:/wss:}
RUDI_WELCOME_CREDITS=50
# Fill these in to switch features on, then: pm2 startOrReload /root/platform/rudi.config.cjs --update-env
# Claude (or your Hephaestus gateway: set ANTHROPIC_BASE_URL too). Default model claude-opus-5-5.
ANTHROPIC_API_KEY=
ANTHROPIC_BASE_URL=
RUDI_MODEL=
RUDI_FALLBACKS=
# Telegram (BotFather)
TELEGRAM_BOT_TOKEN=
TELEGRAM_BOT_USERNAME=
TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 24)
# WhatsApp Cloud API (Meta). Webhook URL: $API_URL/channels/whatsapp
WHATSAPP_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_APP_SECRET=
WHATSAPP_VERIFY_TOKEN=$(openssl rand -hex 16)
WHATSAPP_DISPLAY_NUMBER=
WHATSAPP_NOTICE_TEMPLATE=
# Tuya IoT Platform cloud project
TUYA_ACCESS_ID=
TUYA_ACCESS_SECRET=
TUYA_BASE_URL=https://openapi.tuyaeu.com
# Email (verification codes, password resets)
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
MAIL_FROM=
ENV
  echo "   created /root/platform/rudi/.env"
fi
cat > /root/platform/rudi.config.cjs <<'JS'
// Rudi API on vps-wanzami: native PM2, fronted by Wanzami's Caddy via 172.18.0.1. Separate from ecosystem.config.cjs.
const fs = require("fs");
const env = {};
for (const line of fs.readFileSync("/root/platform/rudi/.env", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && m[2].trim() !== "") env[m[1]] = m[2].trim();
}
module.exports = { apps: [{
  name: "rudi-api", cwd: "/root/platform/rudi-app/apps/rudi", script: "src/main.ts", interpreter: "node", interpreter_args: "--import tsx",
  env: { ...env, NODE_ENV: "production" }, max_memory_restart: "400M", time: true,
}] };
JS
ufw status | grep -q "^4460" || ufw allow from 172.16.0.0/12 to any port 4460 proto tcp comment "docker bridge -> rudi api" >/dev/null
( crontab -l 2>/dev/null | grep -v "backup.mjs /root/platform rudi"; echo "15 */6 * * * cd /root/platform/rudi-app && node scripts/backup.mjs /root/platform rudi >> /root/platform/backups/backup.log 2>&1" ) | crontab -
REMOTE

echo "==> Installing on the server"
"${SSH[@]}" bash -s <<'REMOTE'
set -euo pipefail
cd /root/platform
rm -rf rudi-app.new && mkdir rudi-app.new
tar xzf staging/rudi.tgz -C rudi-app.new
cd rudi-app.new && npm ci --silent --no-audit --no-fund && cd ..
rm -rf rudi-app.prev
[ -d rudi-app ] && mv rudi-app rudi-app.prev
mv rudi-app.new rudi-app
pm2 startOrReload rudi.config.cjs --update-env >/dev/null
sleep 8
if curl -fsS -m 10 localhost:4460/health >/dev/null; then
  echo "   rudi-api healthy"; rm -f staging/rudi.tgz; pm2 save >/dev/null
else
  echo "   UNHEALTHY: rolling back"
  pm2 logs rudi-api --nostream --lines 20 2>&1 | grep -v -i "password\|key=" | tail -20 || true
  rm -rf rudi-app; [ -d rudi-app.prev ] && mv rudi-app.prev rudi-app && pm2 startOrReload rudi.config.cjs --update-env >/dev/null || pm2 delete rudi-api >/dev/null 2>&1 || true
  exit 1
fi
REMOTE
echo "Deployed rudi-api. Routing is a one-time step: ./deploy/caddy-add-rudi.sh"
