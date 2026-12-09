# Rudi lead finder

Finds publicly listed business contacts for Rudi's cold email and calls, in Nigeria, Ghana, Rwanda and South Africa. Three segments:

1. `hosts`: short-let / Airbnb hosts and property managers in Nigeria (Nigeria: Lagos, Abuja, Port Harcourt. Ghana: Accra, Kumasi. Rwanda: Kigali. South Africa: Cape Town, Johannesburg, Durban). The most valuable segment.
2. `developers`: software developers and engineers (early adopters, tinkerers).
3. `partners`: smart-home installers, electricians, real-estate developers and facility managers (resellers and partners).

Output is `leads.csv` and `leads.json` in this folder. Both hold personal data, are gitignored and are in `.vercelignore`. Never commit or deploy them.

## Run it

```bash
npm install
npm run find -- --segment hosts --city lagos --limit 200
npm run find -- --segment all --city all --limit 1000   # everything in sources.json
npm run find -- --segment partners --dry                  # print what it would add, write nothing
npm test                                                  # robots, validation, extraction, dedupe
```

Flags: `--segment hosts|developers|partners|all`, `--country nigeria|ghana|rwanda|south-africa|all`, `--city lagos|accra|kigali|...|all`, `--limit N` (new leads this run), `--sources file`, `--out dir`, `--concurrency 4`, `--dry`.

Each run merges into the existing `leads.json`, so you can run it again after adding sources. Duplicates (same email or same phone) are never added twice. Set `RUDI_DELAY_MS` to slow it down further.

## Sources: `sources.json`

Add to this file; nothing else needs touching. Each group has a `segment`, a `city`, and either:

- `sites`: business or personal websites (a URL, or `{ "url", "name", "personal": true }` for a developer's own site). The script reads the home page plus any contact, about or team page the site links to (up to 4 pages).
- `directories`: list pages. Two modes:
  - default: outbound links to business sites are collected, then each site is read as above (`include` / `exclude` regexes filter links, `maxSites` caps it).
  - `"mode": "listings"`: the directory's own listing pages (ConnectCiti, Finelib) are read, where the business published its details. `scope` limits extraction to the listing's own contact block so a sidebar's other businesses never leak in.

Groups carry a `country`. Used so far: the brands' own short-let websites found through search (hosts), ConnectCiti and Finelib public business directories (partners, hosts), company contact pages and developers' own portfolio sites (developers), and facility-management, electrical and real-estate-developer company sites. See `sources.json` for the full list.

## What it records

`segment, country, name, company, role, email, phone, city, source_url, found_at, notes`

- Emails come only from `mailto:` links, visible text, schema.org data or Cloudflare-protected addresses on the page itself. Emails are never guessed from patterns. No lists are bought.
- Only addresses on the business's own domain, or a free-mail address the business published on its own page, are kept. A web agency's footer address is not.
- Phones are normalised to +E.164 for the lead's own country (+234, +233, +250, +27); numbers from other countries and placeholders are dropped. WhatsApp click-to-chat links count as published numbers.
- A lead can be phone-only (good for calls). Where an email's domain has no mail server, the email is dropped and the phone kept.

## Rules the script enforces

- Only contacts a business or person published for being contacted.
- No Airbnb, Booking.com, LinkedIn, Instagram or GitHub. Marketplaces and social sites are skipped in directory crawls.
- `robots.txt` is read for every host and respected, including `Crawl-delay`. If the file itself is forbidden (401/403) the host is skipped. Hosts asking for more than 12 s between requests are skipped.
- At most one request per host every 1.5 s. User-Agent is `RudiResearchBot/1.0` (no names or emails).
- It never logs in, and stops at CAPTCHAs or bot walls (it does not try to get past them).
- Email syntax is validated, then the domain's MX record (falling back to an A record) is looked up. Role inboxes like `noreply@`, `postmaster@`, `privacy@`, `careers@` are dropped.
- Dedupe by email and by phone. Spreadsheet formulas in scraped text are neutralised in the CSV.
- Quality over count. The real number is whatever was found. Nothing is made up.

## Running every day: `npm run daily`

`npm run daily` takes the next slice of the rotation in `queries.json` (country, city, segment: Nigeria 40%, Ghana, South Africa and Rwanda 20% each; hosts get half the slots), discovers sites, crawls them under the same rules, dedupes against everything already found, stops at `LEADS_DAILY_CAP` (default 60), saves `leads.csv/json`, and posts the new leads to the growth API. State lives in `state/` (cursor, visited sites, query budget, frontier). It prints a `SUMMARY` line with the leads each discovery source produced.

No paid search API and no key is needed. Discovery sources, used when available:

1. **known**: the sites and directories in `sources.json` not visited yet.
2. **frontier**: our own crawler. Outbound links on sites and directories we have read go on a persistent frontier (`state/frontier.json`), limited to the target country's TLDs (`.ng .com.ng .gh .com.gh .rw .co.rw .co.za`) or `.com`/`.net` sites that mention that country's cities. Same robots.txt and rate limits as every crawl.
3. **commoncrawl**: the free public Common Crawl CDX index (`index.commoncrawl.org`), queried per country TLD for URLs containing shortlet, apartments, serviced, airbnb-management, smart-home and similar keywords. The public index is slow and often returns 504; failures are skipped. Set `COMMONCRAWL=off` to disable.
4. **searxng**: your own SearXNG server, via its JSON API (`SEARXNG_URL`, the instance must allow `format=json`). At most one query every `SEARXNG_DELAY_MS` (10 s) and `SEARCH_DAILY_QUERIES` (150) a day, rotated per country, city and segment.

Without `SEARXNG_URL` the job still runs on the first three.

### Server cron (06:00 Africa/Lagos)

```cron
CRON_TZ=Africa/Lagos
0 6 * * * cd /srv/rudi-growth && /usr/bin/npm run daily >> /var/log/rudi-growth.log 2>&1
```

If your cron does not support `CRON_TZ`, use `TZ=Africa/Lagos` in the environment, or `0 5 * * *` on a UTC server (Lagos is UTC+1, no daylight saving).

### Environment for the daily job

| Variable | Purpose | Default |
| --- | --- | --- |
| `GROWTH_API_URL` | Base URL of the Rudi API, e.g. `https://api.example.com` | none (results stay in the files) |
| `GROWTH_IMPORT_TOKEN` | Service token, same value as on the API. It can only import leads. | none |
| `LEADS_DAILY_CAP` | New leads per run | 60 |
| `SEARXNG_URL` | Your SearXNG instance, optional | none |
| `SEARXNG_DELAY_MS`, `SEARCH_DAILY_QUERIES` | Search pace and daily budget | 10000, 150 |
| `COMMONCRAWL` | `off` to skip Common Crawl | on |
| `RUDI_DELAY_MS` | Minimum gap per host | 1500 |

Keep keys and tokens in the server's environment or an untracked env file, never in this repo.

## Using the leads

Import `leads.csv` in the growth admin (Leads, Import CSV). Each lead gets a short code; the landing page takes `?ref=<code>` so a sign-up can be traced back to the lead.

## NDPR and outreach rules

Lead data is personal data under the Nigeria Data Protection Act / NDPR. Our basis is legitimate interest in contacting a business at an address it published for enquiries.

- Message the business about its business use. Do not message private individuals.
- Every email must offer an opt-out. The mail suite adds a working unsubscribe link to every message, and a reply of "stop" must be honoured at once (log it as Unsubscribed on the lead).
- Opted-out and bounced addresses go on the suppression list and are never contacted again, including by re-import.
- Say who you are and why you are writing, and where you found their details when they ask.
- Keep leads only as long as useful. Delete a lead on request.
- Keep `leads.csv` and `leads.json` private. They are not for sharing or deploying.
