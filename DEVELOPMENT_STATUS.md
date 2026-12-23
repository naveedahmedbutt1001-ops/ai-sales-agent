# Development status

Last updated: 21 December 2026.

Legend: **Built** = code complete and type-checked · **Tested** = covered by automated tests run here · **Live-tested** = exercised against the real external service · **Needs config** = waits for a key/account you provide.

Test environment used here: Node 22, Next.js 16.5.3 production build, PostgreSQL 16 with the full migration, PostgREST 12 (the same API layer Supabase uses) and the app's cron endpoint running real jobs end to end. The build container cannot reach Companies House, Tavily, Firecrawl, OpenStreetMap, the Claude API with a key, or your Google accounts, so those integrations are **not live-tested yet**; they will be checked after deployment.

## Verification run

| Check | Result |
|---|---|
| `npm run typecheck` | Pass |
| `npm run lint` | Pass (0 problems) |
| `npm run build` (production) | Pass, 31 routes |
| `npm test` (unit) | 17/17 pass: scoring, normalisation, AES-GCM, signed tokens, MIME/header-injection, unsubscribe footer, reply rules, send window, next window, local midnight, calendar slots, DST-safe time conversion |
| `npm run test:db` (database) | Pass: business isolation FKs, dedupe, queue idempotency/locking/backoff/final failure, double-send lock, inbound hold, unsubscribe stop + business-scoped suppression, out-of-office resume, domain suppression, RLS (anon/non-owner/owner), integrations unreadable by client roles, cascade delete |
| All 143 distinct database queries in the code run against PostgREST | Pass (found and fixed one relationship bug) |
| RPC permissions | Queue/safety functions callable by the server role only; refused for anonymous clients |
| End-to-end cron run (real app → API → Postgres) | Pass: lead scored 73/100 with breakdown, analytics snapshot written, job without website failed cleanly; a rejected Gmail sign-in marks the mailbox *error*, keeps the approved email unsent and pauses sending (no false “sent”) |

## Phases

| Phase | Scope | Status |
|---|---|---|
| 1 Foundation | Auth (single owner), businesses CRUD/archive/delete, global selector, schema, RLS, job queue, cron endpoint, settings, dashboard, jobs page | Built, Tested |
| 2 Business intelligence | Website crawl (robots.txt, cache, SSRF guard), profile + knowledge base, competitor research, manual edit/refresh | Built · Claude **needs config** |
| 3 ICP | Segment generation with evidence, approve/edit/reject | Built · Claude **needs config** |
| 4 Discovery | NL → filters, Companies House advanced search, OpenStreetMap, Tavily, Firecrawl, CSV import/export, dedupe, enrichment, people (CH officers + website, verbatim-verified), published emails only, DNS/MX check, Hunter/ZeroBounce (paid, gated), scoring | Built, scoring Tested · providers **need config / not live-tested** |
| 5 Research + writing | Prospect research with quote verification, sequences, tones, rationale/evidence/CTA, edit/regenerate/approve | Built · Claude **needs config** |
| 6 Campaigns + sending | States, approval gates, launch, pause/resume, emergency stop (campaign + global), limits re-checked at send, windows/days/time zones, unsubscribe link + one-click header, threading, suppression | Built, Tested (DB rules, windows, MIME) · Gmail **needs config** |
| 7 Inbox + meetings | Gmail history sync + fallback, push endpoint, 12 categories (rules + Claude), stop rules, suggested replies with approval, free/busy slots, approved booking with Meet link | Built, rules Tested · Google **needs config** |
| 8 Analytics + command centre | Live analytics, daily snapshots, AI cost per task/business, NL command centre with 12 real tools | Built · Claude **needs config** |

## Integrations

| Integration | Status | Cost |
|---|---|---|
| Supabase | Built, schema tested on Postgres 16 · **project not created yet** (your current organisation is at its 2 free-project limit; waiting for the other account) | Free |
| Claude API | Built (structured outputs, prompt caching, refusal fallbacks, budget guard) · **needs `ANTHROPIC_API_KEY`** | Pay per use, capped by your budget |
| Gmail | Built (send/read/thread/bounce, multiple identities, per-sender approval and cap) · **needs Google OAuth client** | Free |
| Google Calendar | Built (free/busy, events, Meet) · **needs Google OAuth client** | Free |
| Companies House | Built · **needs free key** | Free |
| OpenStreetMap (Overpass + Nominatim) | Built, no key · not live-tested | Free |
| Built-in crawler | Built, tested for parsing | Free |
| Tavily / Firecrawl | Built, free-tier caps (900/month default) · **need keys** | Free tier |
| Hunter / ZeroBounce | Built, disabled until key + explicit approval | Paid |

## Known limitations

* On phones, navigation is a scrollable bar; the business selector is in the sidebar (tablet width and up).
* Emails are plain text (best for deliverability); no open/click tracking by design.
* Reclassifying a reply from “stop” categories to out-of-office does not restart a stopped sequence; restart by adding the lead to a new campaign.
* Campaign daily limits count per campaign; the per-sender cap protects the mailbox across campaigns.
* Companies House discovery covers UK companies; elsewhere discovery relies on OpenStreetMap and web search.

## Outlook calendar (2026-12-23)

* Calendar can be Outlook.com / Microsoft 365 (Microsoft Graph) or Google. Microsoft sign-in asks only for Calendars.ReadWrite + User.Read + offline_access; tokens are stored encrypted and refreshed (Microsoft rotates refresh tokens).
* Free time is read from the calendar view (personal accounts have no free/busy endpoint); events marked free or cancelled are ignored. Booking still needs your approval on the Meetings page; Graph sends the invitation. An online meeting link is requested, and the event is booked without one if the account cannot create it.
* Unit-tested with mocked Microsoft responses (paging, free/cancelled filtering, token refresh, broken sign-in, meeting-link fallback). Not yet tested against a real Outlook.com account.
* Needs MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET in Hostinger; redirect URI https://sales.tfix.solutions/api/oauth/microsoft/callback.

## Own-domain mailboxes (2026-12-23)

* Sender identities can be a standard SMTP/IMAP mailbox (Hostinger preset: smtp.hostinger.com:465, imap.hostinger.com:993) as well as Gmail. The password is verified against both servers, then stored AES-256-GCM encrypted; it is never sent to the browser.
* Same rules as Gmail: approval before sending, per-mailbox daily cap (raising it needs approval), unsubscribe header and link, suppression, stop on reply/unsubscribe/bounce.
* Replies are matched by In-Reply-To/References to the Message-IDs we sent; bounces by X-Failed-Recipients / delivery-status. Unrelated mail in the inbox is ignored. A copy of each sent email is saved to the mailbox's Sent folder (best effort).
* Several mailboxes per campaign ("Extra mailboxes"): new leads go to the mailbox with the largest share of today's cap left; each lead's follow-ups come from the mailbox that sent its first email.
* Warm-up per mailbox: cap starts at N/day and rises by M/day up to the approved cap.
* SPF / DKIM / DMARC / MX check per sending domain on the Integrations page (public DNS lookups; DKIM checks common selectors incl. Hostinger's hostingermail-a/b/c).
* Tested locally: a test SMTP server received 2-step sequences split across two mailboxes with correct threading headers and warm-up limits; a test IMAP server delivered a reply (matched, classified unsubscribe, suppressed), a bounce (matched, suppressed) and an unrelated email (ignored). Not yet tested against the real Hostinger mailbox.
* Hostinger Mail limits: 1,000 emails/day per mailbox on Business Starter, 100/day on free/trial mailboxes, 100 recipients per message.

## Deployment state (2026-12-22)

* Supabase project "Automation XXXXXX" (eu-central-1): init + hardening migrations applied; security advisor shows only the intentional is_owner() warning.
* Hostinger: Node.js 22 site sales.tfix.solutions, built from GitHub main with auto-deploy on push. Build needs `experimental.turbopackPluginRuntimeStrategy: "workerThreads"` (Hostinger's build sandbox blocks loopback TCP).
* Environment set by Claude: Supabase URL and anon key, APP_URL, ENCRYPTION_KEY, CRON_SECRET, JOB_BATCH_SIZE, JOB_TIME_BUDGET_MS. Owner adds secrets in hPanel: SUPABASE_SERVICE_ROLE_KEY, OWNER_EMAIL, ANTHROPIC_API_KEY, Google OAuth, optional data-source keys. Note: the Hostinger API's env replace is a full replace, so add variables in hPanel instead of re-running it.
* Cron: every minute, `curl -H "x-cron-key: …" https://sales.tfix.solutions/api/cron`.

## Next steps

1. Owner: add secrets in hPanel, create the owner user in Supabase Auth, disable sign-ups, set Site URL to https://sales.tfix.solutions.
2. Google OAuth client with redirect https://sales.tfix.solutions/api/oauth/google/callback; connect and approve one Gmail sender.
3. Live-test each integration and record results here.
