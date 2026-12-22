# Deployment guide — Hostinger + Supabase + Google

Target: Hostinger **Business Web Hosting** (Node.js web apps, Node 18–24, 120-second request limit, cron jobs, no long-running workers), Supabase (free plan is enough to start), Google Workspace or Gmail.

Order: 1 Supabase → 2 GitHub → 3 Hostinger app → 4 environment variables → 5 cron → 6 Google OAuth → 7 first login and setup.

---

## 1. Supabase

1. Create a project (region close to you, e.g. London `eu-west-2`). Save the database password in your password manager.
2. **SQL Editor** → run each file in `supabase/migrations/` in name order (`…_init.sql`, then `…_hardening.sql`) once on an empty project. They create every table, index, function, trigger and row-level security policy.
3. **Authentication → Sign In / Providers → Email**: keep Email enabled, **turn off “Allow new users to sign up”**.
4. **Authentication → Users → Add user → Create new user**: your email (must equal `OWNER_EMAIL`) and a strong password, tick *Auto confirm*.
5. **Authentication → URL Configuration**: Site URL = your app URL (e.g. `https://sales.example.com`).
6. **Project Settings → API**: copy the Project URL, the public key (`anon` or `sb_publishable_…`) and the secret key (`service_role` or `sb_secret_…`). The secret key goes only into Hostinger's environment variables, never into code or Git.

Backups: the free plan keeps daily backups for a short window only. For your own copies, schedule `pg_dump` from any machine with the connection string from **Project Settings → Database**, e.g. weekly:
`pg_dump "postgresql://postgres:…@db.<ref>.supabase.co:5432/postgres" -Fc -f sales-agent-$(date +%F).dump`.
Free projects pause after a week without traffic; the every-minute cron keeps it active.

## 2. GitHub

Push this folder to a **private** repository. `.env*` files are ignored (except `.env.example`). Never commit real keys.

## 3. Hostinger Node.js app

hPanel → **Websites → Add website → Node.js Apps** (or *Deploy Node.js app*):

| Setting | Value |
|---|---|
| Source | Import from GitHub → the private repo, branch `main` |
| Framework | Next.js |
| Node.js version | 22.x |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Start command | `npm start` |
| Domain | a subdomain such as `sales.yourdomain.com` (keeps your main sites untouched) |

SSL: hPanel → **Security → SSL** → install the free certificate for the domain (usually automatic). Use `https://` in `APP_URL`.

Each push to `main` can redeploy (enable auto-deploy) or redeploy from hPanel. Changing a `NEXT_PUBLIC_*` variable needs a rebuild.

## 4. Environment variables

hPanel → the Node.js site → **Environment variables**. Use `.env.example` as the checklist. Required:
`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `OWNER_EMAIL`, `APP_URL`, `ENCRYPTION_KEY` (`openssl rand -base64 32`), `CRON_SECRET` (`openssl rand -hex 24`), `ANTHROPIC_API_KEY`.

Optional: Google keys (step 6), `COMPANIES_HOUSE_API_KEY` (free, recommended for UK), `TAVILY_API_KEY`, `FIRECRAWL_API_KEY`, `CONTACT_EMAIL_FOR_APIS`. Provider keys can also be entered later on the Integrations page, where they are stored encrypted.

Check: `https://YOUR-DOMAIN/api/health` returns `{"ok":true,"configured":true,…}`.

## 5. Cron (the background processor)

hPanel → **Advanced → Cron Jobs** → Custom, every minute (`* * * * *`), command:

```bash
curl -fsS -m 90 -H "x-cron-key: YOUR_CRON_SECRET" https://YOUR-DOMAIN/api/cron > /dev/null 2>&1
```

Each call processes a bounded batch (default 4 jobs, 55 s budget) and returns. The Background Jobs page shows when it last ran and warns if it stops. Daily analytics snapshots, inbox sync (every 5 minutes per mailbox) and scheduled sends are all driven by this one cron job.

Optional VPS/always-on worker: if you later move to a VPS, run the same endpoint in a loop (`while true; do curl …; sleep 20; done` under systemd) or raise `JOB_BATCH_SIZE`; no code changes are needed.

## 6. Google (Gmail + Calendar)

1. [Google Cloud Console](https://console.cloud.google.com) → new project → **APIs & Services → Library**: enable **Gmail API** and **Google Calendar API**.
2. **OAuth consent screen**: User type *Internal* if you use Google Workspace (no review needed), otherwise *External*. Add your sending addresses as test users. Scopes requested by the app:
   * Gmail: `gmail.send`, `gmail.readonly` (read is used only to fetch replies in threads the agent started), `openid`, `email`
   * Calendar: `calendar.events`, `calendar.freebusy`
3. **Credentials → Create credentials → OAuth client ID → Web application**. Authorised redirect URI: `https://YOUR-DOMAIN/api/oauth/google/callback`. Put the client ID/secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, rebuild/restart.
4. **Important:** while an *External* app is in *Testing* status, Google expires refresh tokens after 7 days. Either use a Workspace *Internal* app or publish the app (*In production*; `gmail.readonly` is a restricted scope, so Google may ask for verification if others use it — for your own accounts you can proceed past the unverified-app warning).
5. In the app: **Integrations → Connect Gmail** for each sender (per business or shared), then **Approve** each sender and set its daily cap (start at 20–30/day on a new mailbox, warm up gradually). **Connect Calendar** and choose it per business (Business → Profile).
6. Optional push notifications instead of polling: create a Pub/Sub topic, grant `gmail-api-push@system.gserviceaccount.com` *Publisher* on it, create a push subscription to `https://YOUR-DOMAIN/api/gmail/push?token=GMAIL_PUSH_SECRET`, set `GMAIL_PUBSUB_TOPIC` and `GMAIL_PUSH_SECRET`.

Deliverability: set up SPF, DKIM and DMARC for each sending domain (Google Workspace → Apps → Gmail → Authenticate email). Keep volumes low and personal.

## 7. First run

1. Sign in at `https://YOUR-DOMAIN/login` with the owner account.
2. **Businesses → Add business** (website, sender name, signature, postal address, time zone, booking link), then **Analyse website**.
3. **ICP Builder → Generate**, approve segments.
4. **Company Discovery** → describe the companies you want. Watch **Background Jobs**.
5. **Campaigns → New**, choose a segment and approved sender → **Prepare** → review/edit/approve the drafted emails → **Approve campaign** → **Launch**.

---

## Troubleshooting

| Symptom | Check |
|---|---|
| “Missing server configuration” banner | Environment variables in hPanel; rebuild after changing `NEXT_PUBLIC_*`. `/api/health` lists how many are missing. |
| Can't sign in | The user exists in Supabase Auth, its email equals `OWNER_EMAIL`, sign-ups disabled doesn't block existing users. |
| Jobs stay *pending* | Cron job command/secret; Background Jobs page shows the last run. `curl` the endpoint manually and read the JSON. |
| Jobs fail with “requires configuration” | The named integration (Claude, Google, Companies House…) is missing a key. Add it, then **Retry** on the Jobs page. |
| “Monthly AI budget reached” | Settings → raise the budget or wait for next month. |
| Gmail shows *error* | Google rejected the saved sign-in (revoked, password change, 7-day testing expiry). Integrations → Reconnect. Approved emails wait and send after reconnecting. |
| Emails not sending | Campaign *Active*, inside its sending window/day, sender *active*, daily limits not reached, global emergency stop off, lead not suppressed. |
| Replies not appearing | Only replies in threads the agent started are imported. Check the Gmail integration's last sync on Integrations. |
| 120-second timeouts | Lower `JOB_BATCH_SIZE` or `JOB_TIME_BUDGET_MS`. Each job is designed to finish well under the limit. |
| Supabase project paused | Free projects pause when idle; restore it in the dashboard. The cron job normally prevents this. |
