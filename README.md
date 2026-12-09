# Rudi

Text your home. Every device, one conversation.

| Folder | What it is | Live |
|---|---|---|
| `landing/` | Marketing site with the 3D demo and the waitlist (Vercel function + private Blob) | rudi-landing.vercel.app |
| `console/` | Home console (`index.html`) and the founders' growth admin (`admin.html`) | rudi-home-console.vercel.app |
| `api/` | Rudi API: accounts, homes, the brain (rules + Claude), confirmations, credits, WhatsApp/Telegram, short-lets, Rudi Local hub, growth tracker | rudi-api.167-233-26-153.sslip.io |
| `api/apps/rudi/hub/` | Rudi Local agent that runs next to Home Assistant in each home | |
| `growth/` | Daily lead finder (own crawler + self-hosted SearXNG + Common Crawl) | cron on the server |
| `film/` | Unveil film rendered from the 3D scene, and the host film prompts | |

## Working on it
- API: `cd api && npm install && npm run dev -w @platform/rudi-api` (port 4460). Tests: `npm test -w @platform/rudi-api`. Details in `api/apps/rudi/README.md`.
- Console and landing are static: deploy each folder with `vercel deploy --prod --yes`.
- Deploy the API with `api/deploy/deploy-rudi.sh` (Rudi only; it never touches other apps on the server).

Secrets live only in `.env` files on the server and in Vercel. Lead data is personal and never committed.
