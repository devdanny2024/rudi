#!/bin/sh
# Download every Rudi waitlist sign-up as CSV.
# Usage: ./scripts/export-waitlist.sh [output.csv]   (reads WAITLIST_ADMIN_KEY from .env.local)
set -e
cd "$(dirname "$0")/.."
KEY=$(grep '^WAITLIST_ADMIN_KEY=' .env.local | cut -d= -f2-)
[ -n "$KEY" ] || { echo "WAITLIST_ADMIN_KEY missing from .env.local" >&2; exit 1; }
OUT=${1:-waitlist-$(date +%Y-%m-%d).csv}
curl -fsS https://rudi-landing.vercel.app/api/waitlist -H "authorization: Bearer $KEY" -o "$OUT"
echo "Saved $(($(wc -l < "$OUT") - 1)) sign-ups to $OUT"
