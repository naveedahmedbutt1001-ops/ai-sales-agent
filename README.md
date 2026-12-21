# Personal AI Sales Agent

A private, single-owner B2B sales development agent for running outreach for several of your own businesses (for example Tfix, Countify, Floofy Paws) from one place. It researches each business, proposes ideal customer profiles, finds real companies and decision-makers from public sources, scores leads transparently, researches prospects with cited evidence, drafts personalised emails, sends approved sequences from your Gmail within strict limits, classifies replies, drafts responses and books meetings in Google Calendar after you approve them.

It is built to run on **Hostinger Business Web Hosting** (Node.js app + cron, no persistent workers) with **Supabase** for the database and login.

> Nothing is sent, booked or paid for without your approval. The agent never invents companies, people, emails or verification results; every fact it uses links to where it came from.

---

## What it does

| Area | What you get |
|---|---|
| Businesses | Unlimited workspaces, each fully isolated (every row carries `business_id`, enforced by composite foreign keys). Add, edit, archive, delete. Global business selector. |
| Market research | Crawls your website (cached), builds a business profile and knowledge base you can edit; competitor research with sources. |
| ICP builder | Claude proposes customer segments with rationale and evidence; you approve, edit or reject. |
| Company discovery | Plain-English requests (“Find 50 independent restaurants in London”) become filters for Companies House, OpenStreetMap and (optional) Tavily/Firecrawl. De-duplicated by domain, registry number and name+location. |
| People & contacts | Decision-makers from Companies House officer records and the company’s own website (names verified verbatim on the page). Only published emails are stored; no guessed patterns. DNS/MX check built in; Hunter/ZeroBounce optional (paid, off until approved). |
| Lead scoring | Deterministic 0–100 score with a per-factor breakdown. “Evidence of demand” is always labelled as inferred. |
| Prospect research | Evidence list with source URLs and verbatim quotes; marks “insufficient information” rather than inventing. |
| Campaigns | Draft → Researching → Awaiting approval → Ready → Active → Paused/Completed/Failed. Sequences (default: day 0, +3, +7), tones, edit/regenerate/approve per email, daily limits, sending windows and days per time zone, pause, resume, emergency stop. |
| Sending | Gmail API, plain-text with unsubscribe link and one-click `List-Unsubscribe`, postal address footer, threading for follow-ups, double-send lock, per-campaign and per-sender daily caps re-checked at send time. |
| AI inbox | Gmail sync (push or 5-minute polling) of replies in threads the agent started only. 12 categories (rules first, Claude only when needed). Sequences stop on any genuine reply, unsubscribe or bounce. Suggested replies need approval. |
| Meetings | Free/busy slots from Google Calendar, propose → approve → event with Meet link and invitation. |
| Analytics | Real counts per business and campaign, reply categories, AI cost, daily history. |
| Command centre | Type “Find 30 accountants in Leeds for Countify” or “Pause the Floofy Paws campaign”. Claude calls real app functions; approval-gated actions are not exposed to it. |
| Cost control | Model per task tier (Opus 5.5 / Sonnet 5.5 / Haiku 5.5 by default), monthly budget (global and per business), token and cost log per call, prompt caching, research and crawl caches. |

## Approval gates (semi-autonomous)

You must approve: launching a campaign and its first batch, objective changes (auto-pauses until re-approved), each new Gmail sender, increases to the daily send limit, AI-drafted replies, meetings, and paid data providers. Approved follow-ups send automatically (if enabled for the campaign) and stop on a genuine reply, unsubscribe, bounce or your stop.

---

## Architecture

```
Browser ──> Next.js 16 app (Hostinger Node.js)
              │  server components + server actions (service-role key stays on the server)
              ├── /api/cron  ← Hostinger cron every minute (x-cron-key)
              │      runs one bounded batch: claim jobs (FOR UPDATE SKIP LOCKED) → handlers → complete/fail/defer
              ├── /api/oauth/google/*, /api/gmail/push, /api/unsubscribe (public, signed)
              └── /api/command (Claude tool-use loop over real app functions)
Supabase Postgres: all data, job queue, RLS (owner only), triggers for stop/suppress rules
External: Claude API, Gmail API, Google Calendar, Companies House, OpenStreetMap, optional Tavily/Firecrawl/Hunter/ZeroBounce
```

* **No persistent worker needed.** Long work is split into small jobs in `background_jobs`. Each cron call processes jobs for up to `JOB_TIME_BUDGET_MS` (55 s default) and exits. Jobs have retries with exponential backoff, idempotency keys, leases, and never hold a database transaction during a Claude or HTTP call.
* **Security.** Only `OWNER_EMAIL` can sign in. The service-role key is only used on the server after an owner check. OAuth tokens and API keys are encrypted with AES-256-GCM (`ENCRYPTION_KEY`) before storage; the `integrations` table is not readable by browser roles at all.

Code map: `src/lib/jobs/handlers/*` (agents and workers), `src/lib/providers/*` (data provider adapters behind common interfaces), `src/lib/ai/*` (Claude wrapper, prompts, schemas), `src/lib/google/*`, `src/app/(app)/*` (screens + server actions), `supabase/migrations/*` (schema).

---

## Local development

Requirements: Node.js 20.9+ (22 recommended), a Supabase project.

```bash
npm install
cp .env.example .env.local   # fill in values
npm run dev                  # http://localhost:3000
```

Apply the database schema once: Supabase Dashboard → SQL Editor → paste and run `supabase/migrations/20261221000001_init.sql` (or `supabase db push` with the CLI).

To process background jobs locally, call the cron endpoint in another terminal:

```bash
while true; do curl -s -H "x-cron-key: $CRON_SECRET" http://localhost:3000/api/cron; echo; sleep 60; done
```

or press **Run a batch now** on the Background Jobs page.

### Tests

```bash
npm run typecheck   # route types + TypeScript
npm test            # unit tests (scoring, crypto, MIME, reply rules, send windows, calendar slots, time zones)
npm run lint
TEST_DATABASE_URL=postgres://postgres@localhost:5432/scratch npm run test:db   # schema + integrity tests on a scratch Postgres
```

`test:db` applies the migration to an empty database (with a small stand-in for Supabase's `auth` schema) and checks business isolation, deduplication, queue locking/backoff/idempotency, the double-send lock, stop/suppress triggers, row-level security and cascading deletes. Use a throwaway database: it creates tables.

---

## Deployment

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for the full Hostinger + Supabase + Google setup, cron, OAuth callback URLs, domain/SSL, backups and troubleshooting.

Status of each feature (implemented / tested / needs configuration): **[DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md)**.

## Compliance notes

You are responsible for lawful outreach. In the UK, B2B emails to corporate subscribers are allowed under PECR with a clear opt-out, but sole traders and some partnerships count as individuals and need consent. Keep the postal address and unsubscribe link on (Business settings), honour opt-outs (automatic), and respect GDPR legitimate-interest assessments. Do not use the app to scrape private LinkedIn data; it does not do so.
