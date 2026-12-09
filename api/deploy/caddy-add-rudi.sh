#!/usr/bin/env bash
# One-time routing for the Rudi API on vps-wanzami's shared Caddy. Same safe procedure as caddy-install.sh:
# back up, build a candidate, VALIDATE it, reload gracefully (no container restart), then keep the file on disk in step.
# It only ADDS the Rudi block; every other site's configuration is left exactly as it is.
set -euo pipefail
KEY="${SSH_KEY:-$HOME/.ssh/wanzami_vps}"; HOST="${DEPLOY_HOST:-root@167.233.26.153}"
cd "$(dirname "$0")"
ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "$HOST" 'cat > /tmp/rudi-snippet' < Caddyfile.rudi.snippet
ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "$HOST" bash -s <<'REMOTE'
set -euo pipefail
cd /root/wanzami/deploy
if grep -q "rudi-api.167-233-26-153.sslip.io" Caddyfile; then echo "already installed"; exit 0; fi
cp -p Caddyfile "Caddyfile.bak-before-rudi-api-$(date +%Y%m%d%H%M%S)"
cat Caddyfile /tmp/rudi-snippet > /tmp/Caddyfile.new
docker cp /tmp/Caddyfile.new wanzami-caddy-1:/tmp/Caddyfile.new
docker exec wanzami-caddy-1 caddy validate --config /tmp/Caddyfile.new --adapter caddyfile
docker exec wanzami-caddy-1 caddy reload --config /tmp/Caddyfile.new --adapter caddyfile
cat /tmp/Caddyfile.new > /root/wanzami/deploy/Caddyfile   # in place, so the bind mount stays valid
rm -f /tmp/Caddyfile.new /tmp/rudi-snippet
echo "rudi routing installed"
REMOTE
