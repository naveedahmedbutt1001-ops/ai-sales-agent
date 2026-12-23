import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { envStatus } from "@/lib/env";
import { googleConfigured, redirectUri } from "@/lib/google/oauth";
import { microsoftConfigured, microsoftRedirectUri } from "@/lib/microsoft/graph";
import { claudeConfigured } from "@/lib/ai/claude";
import { providerStates } from "@/lib/providers/registry";
import { PageHeader, Notice } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { fmtDate, nowMs } from "@/lib/utils";
import { effectiveDailyCap, type Warmup } from "@/lib/email/caps";
import type { DnsCheck } from "@/lib/email/dns";
import {
  approveSenderAction, disableIntegrationAction, removeIntegrationAction, removeProviderKeyAction, saveProviderKeyAction,
  setProviderCapAction, testGmailAction, toggleProviderAction, updateSenderCapAction, connectMailboxAction, testMailboxAction, checkSenderDnsAction, setWarmupAction,
} from "./actions";

function Check({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b py-2 last:border-0">
      <div><p className="text-sm font-medium">{label}</p>{detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}</div>
      <Badge variant={ok ? "success" : "warning"}>{ok ? "configured" : "requires configuration"}</Badge>
    </div>
  );
}

function SenderDns({ dns }: { dns?: DnsCheck }) {
  if (!dns) return null;
  const rows: [string, { ok: boolean; note?: string }][] = [
    ["SPF", dns.spf], ["DKIM", dns.dkim], ["DMARC", dns.dmarc], ["MX", { ok: dns.mx.ok, note: dns.mx.ok ? dns.mx.hosts.join(", ") : "No MX records: replies and bounces cannot reach this domain." }],
  ];
  return (
    <div className="grid gap-1 rounded-md bg-muted/40 p-2 text-xs">
      <p className="text-muted-foreground">{dns.domain}, checked {fmtDate(dns.checked_at)}</p>
      {rows.map(([k, v]) => (
        <p key={k}><Badge variant={v.ok ? "success" : "warning"}>{k}</Badge> <span className="text-muted-foreground">{v.note}</span></p>
      ))}
    </div>
  );
}

export default async function IntegrationsPage({ searchParams }: PageProps<"/integrations">) {
  await requireOwner();
  const sp = await searchParams;
  const [oauth, providers, settings] = await Promise.all([
    db().from("integrations").select("id, provider, account_email, status, enabled, approved_at, daily_send_cap, last_sync_at, last_error, scopes, created_at, config").in("kind", ["oauth", "password"]).order("created_at"),
    providerStates(),
    db().from("application_settings").select("last_cron_at, last_cron_summary").eq("id", 1).single(),
  ]);
  const env = envStatus();
  const gmail = (oauth.data ?? []).filter((i) => i.provider === "gmail" || i.provider === "mailbox");
  const cal = (oauth.data ?? []).filter((i) => i.provider === "google_calendar" || i.provider === "outlook_calendar");
  const lastCron = settings.data?.last_cron_at ? new Date(settings.data.last_cron_at) : null;
  const cronHealthy = lastCron ? nowMs() - lastCron.getTime() < 10 * 60_000 : false;

  return (
    <>
      <PageHeader title="Integrations" description="Status is checked live. Nothing here is simulated: an integration is either configured and working, or clearly marked as needing configuration." />
      {typeof sp.error === "string" ? <div className="mb-4"><Notice tone="error">Google connection failed: {sp.error}</Notice></div> : null}
      {typeof sp.connected === "string" ? <div className="mb-4"><Notice tone="success">Connected {sp.connected.replace(/_/g, " ")}. {sp.connected === "gmail" ? "Approve the sender identity below before it can send." : ""}</Notice></div> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Core configuration</CardTitle><CardDescription>Server environment variables (set in Hostinger, never in the browser).</CardDescription></CardHeader>
          <CardContent>
            <Check ok={env.ok} label="Supabase, owner, encryption, cron secret" detail={env.ok ? undefined : `Missing: ${env.missing.join(", ")}`} />
            <Check ok={claudeConfigured()} label="Claude API (ANTHROPIC_API_KEY)" detail="Required for analysis, ICPs, research, email writing and reply classification." />
            <Check ok={microsoftConfigured()} label="Microsoft app (Outlook calendar)" detail={`Redirect URI to register: ${env.ok ? microsoftRedirectUri() : "set APP_URL first"}`} />
            <Check ok={googleConfigured()} label="Google OAuth client" detail={`Redirect URI to register: ${env.ok ? redirectUri() : "set APP_URL first"}`} />
            <div className="flex items-start justify-between gap-3 py-2">
              <div>
                <p className="text-sm font-medium">Scheduled processor (cron)</p>
                <p className="text-xs text-muted-foreground">Last run: {lastCron ? fmtDate(lastCron) : "never"}{settings.data?.last_cron_summary ? ` · ${JSON.stringify(settings.data.last_cron_summary).slice(0, 120)}` : ""}</p>
              </div>
              <Badge variant={cronHealthy ? "success" : "warning"}>{cronHealthy ? "running" : "not running"}</Badge>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Sender identities</CardTitle>
            <CardDescription>Your own-domain mailbox (SMTP/IMAP) or a Gmail account. Each must be approved before it can send. Daily caps protect deliverability; raising one needs approval.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {gmail.length === 0 ? <p className="text-sm text-muted-foreground">No sender connected yet.</p> : null}
            {gmail.map((g) => (
              <div key={g.id} className="grid gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{g.account_email} <span className="text-xs font-normal text-muted-foreground">({g.provider === "mailbox" ? "mailbox" : "Gmail"})</span></span>
                  <StatusBadge status={g.status} />
                </div>
                {g.last_error ? <p className="text-xs text-destructive">{g.last_error}</p> : null}
                <p className="text-xs text-muted-foreground">Last inbox sync: {fmtDate(g.last_sync_at)} · daily cap {g.daily_send_cap ?? "—"}{(g.config as { warmup?: Warmup })?.warmup?.enabled ? ` · warming up: ${effectiveDailyCap(g)}/day today` : ""}</p>
                <SenderDns dns={(g.config as { dns?: DnsCheck })?.dns} />
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground">Warm-up (gradual daily cap)</summary>
                  <ActionForm action={setWarmupAction.bind(null, g.id)}>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1.5"><input type="checkbox" name="warmup_enabled" defaultChecked={Boolean((g.config as { warmup?: Warmup })?.warmup?.enabled)} /> On</label>
                      <span>start at</span><Input name="warmup_start" type="number" min={1} max={50} defaultValue={(g.config as { warmup?: Warmup })?.warmup?.start ?? 5} className="h-8 w-16" />
                      <span>then +</span><Input name="warmup_increment" type="number" min={0} max={20} defaultValue={(g.config as { warmup?: Warmup })?.warmup?.increment ?? 2} className="h-8 w-16" /><span>per day, up to the daily cap</span>
                      <label className="flex items-center gap-1.5"><input type="checkbox" name="warmup_restart" /> restart from day 1</label>
                      <SubmitButton size="sm" variant="outline">Save</SubmitButton>
                    </div>
                  </ActionForm>
                </details>
                {g.status === "pending_approval" ? (
                  <ActionForm action={approveSenderAction.bind(null, g.id)}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input name="daily_send_cap" type="number" min={1} max={500} defaultValue={g.daily_send_cap ?? 30} className="w-24" />
                      <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" name="confirm" /> I approve this account to send outreach</label>
                      <SubmitButton size="sm" variant="success">Approve sender</SubmitButton>
                    </div>
                  </ActionForm>
                ) : g.status === "active" ? (
                  <ActionForm action={updateSenderCapAction.bind(null, g.id)}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input name="daily_send_cap" type="number" min={1} max={500} defaultValue={g.daily_send_cap ?? 30} className="w-24" />
                      <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" name="confirm" /> Approve increase</label>
                      <SubmitButton size="sm" variant="outline">Update cap</SubmitButton>
                    </div>
                  </ActionForm>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <ActionButton size="sm" variant="outline" action={(g.provider === "mailbox" ? testMailboxAction : testGmailAction).bind(null, g.id)}>Test connection</ActionButton>
                  {g.provider === "gmail" ? <Button size="sm" variant="outline" asChild><a href={`/api/oauth/google/start?purpose=gmail&hint=${encodeURIComponent(g.account_email ?? "")}`}>Reconnect</a></Button> : null}
                  <ActionButton size="sm" variant="outline" action={checkSenderDnsAction.bind(null, g.id)}>Check SPF / DKIM / DMARC</ActionButton>
                  {g.status !== "disabled" ? <ActionButton size="sm" variant="ghost" action={disableIntegrationAction.bind(null, g.id)}>Disable</ActionButton> : null}
                  <ActionButton size="sm" variant="ghost" action={removeIntegrationAction.bind(null, g.id)} confirm="Remove this account? Its sent history stays.">Remove</ActionButton>
                </div>
              </div>
            ))}
            <details className="rounded-lg border p-3" open={gmail.length === 0}>
              <summary className="cursor-pointer text-sm font-medium">Connect your own-domain mailbox (SMTP/IMAP)</summary>
              <ActionForm action={connectMailboxAction}>
                <div className="mt-3 grid gap-2">
                  <Input name="email" type="email" placeholder="info@yourdomain.com" required autoComplete="off" />
                  <Input name="password" type="password" placeholder="Mailbox password" required autoComplete="new-password" />
                  <p className="text-xs text-muted-foreground">The password is checked against the mail server, then stored encrypted on the server. It is never shown again.</p>
                  <select name="preset" defaultValue="hostinger" className="h-9 rounded-md border bg-background px-2 text-sm">
                    <option value="hostinger">Hostinger mail (smtp.hostinger.com:465, imap.hostinger.com:993)</option>
                    <option value="custom">Other provider (enter servers below)</option>
                  </select>
                  <div className="grid grid-cols-[1fr_6rem] gap-2">
                    <Input name="smtp_host" placeholder="SMTP server (other provider only)" />
                    <Input name="smtp_port" type="number" placeholder="465" />
                    <Input name="imap_host" placeholder="IMAP server (other provider only)" />
                    <Input name="imap_port" type="number" placeholder="993" />
                  </div>
                  <SubmitButton size="sm">Check and connect mailbox</SubmitButton>
                </div>
              </ActionForm>
            </details>
            <Button asChild disabled={!googleConfigured()} variant="outline">
              <a href={googleConfigured() ? "/api/oauth/google/start?purpose=gmail" : "#"}>Connect a Gmail / Google Workspace account</a>
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Calendar</CardTitle><CardDescription>Outlook or Google. Used to check availability and create meetings after you approve them. Pick the calendar for each business on its settings page.</CardDescription></CardHeader>
          <CardContent className="grid gap-3">
            {cal.map((g) => (
              <div key={g.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                <span className="text-sm font-medium">{g.account_email} <span className="text-xs font-normal text-muted-foreground">({g.provider === "outlook_calendar" ? "Outlook" : "Google"})</span></span>
                <div className="flex items-center gap-2">
                  <StatusBadge status={g.status} />
                  {g.provider === "outlook_calendar" ? <Button size="sm" variant="outline" asChild><a href="/api/oauth/microsoft/start">Reconnect</a></Button> : null}
                  <ActionButton size="sm" variant="ghost" action={removeIntegrationAction.bind(null, g.id)} confirm="Remove calendar connection?">Remove</ActionButton>
                </div>
                {g.last_error ? <p className="w-full text-xs text-destructive">{g.last_error}</p> : null}
              </div>
            ))}
            <Button asChild variant={microsoftConfigured() ? "default" : "outline"}><a href={microsoftConfigured() ? "/api/oauth/microsoft/start" : "#"}>Connect Outlook Calendar (Outlook.com / Microsoft 365)</a></Button>
            {!microsoftConfigured() ? <p className="text-xs text-muted-foreground">Needs MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET. Redirect URI to register: {env.ok ? microsoftRedirectUri() : "set APP_URL first"}</p> : null}
            <Button asChild variant="outline"><a href={googleConfigured() ? "/api/oauth/google/start?purpose=google_calendar" : "#"}>Connect Google Calendar</a></Button>
          </CardContent>
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Lead data providers</CardTitle>
          <CardDescription>
            Free sources work out of the box. Keyed free tiers are capped below their free allowance by default. Paid providers stay off until you approve them, and the app never buys credits.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <THead><TR><TH>Provider</TH><TH>Cost</TH><TH>Status</TH><TH>Usage this month</TH><TH>Key</TH><TH>Controls</TH></TR></THead>
            <TBody>
              {providers.map((p) => (
                <TR key={p.info.id}>
                  <TD className="max-w-xs">
                    <p className="font-medium">{p.info.label}</p>
                    <p className="text-xs text-muted-foreground">{p.info.notes} <a className="text-primary hover:underline" href={p.info.docsUrl} target="_blank" rel="noreferrer">Docs</a></p>
                  </TD>
                  <TD><Badge variant={p.info.cost === "paid" ? "warning" : p.info.cost === "free" ? "success" : "secondary"}>{p.info.cost.replace("_", " ")}</Badge></TD>
                  <TD><StatusBadge status={p.status} />{p.reason ? <p className="mt-1 text-xs text-muted-foreground">{p.reason}</p> : null}</TD>
                  <TD>
                    <ActionForm action={setProviderCapAction.bind(null, p.info.id)} success="Cap saved">
                      <div className="flex items-center gap-1 text-xs">
                        <span className="tabular-nums">{p.usedThisMonth} /</span>
                        <Input name="cap" type="number" min={0} placeholder="no cap" defaultValue={p.monthlyCap ?? ""} className="h-7 w-20 text-xs" />
                        <SubmitButton size="sm" variant="ghost" className="h-7 px-2">Set</SubmitButton>
                      </div>
                    </ActionForm>
                  </TD>
                  <TD>
                    {p.info.envKey ? (
                      <div className="grid gap-1">
                        <span className="text-xs text-muted-foreground">{p.keySource === "database" ? "Saved (encrypted)" : p.keySource === "environment" ? `From ${p.info.envKey}` : "Not set"}</span>
                        <ActionForm action={saveProviderKeyAction.bind(null, p.info.id)} resetOnSuccess>
                          <div className="flex gap-1"><Input name="api_key" type="password" autoComplete="off" placeholder="Paste key" className="h-7 w-36 text-xs" /><SubmitButton size="sm" variant="outline" className="h-7">Save</SubmitButton></div>
                        </ActionForm>
                        {p.keySource === "database" ? <ActionButton size="sm" variant="ghost" className="h-6 justify-start px-0 text-xs" action={removeProviderKeyAction.bind(null, p.info.id)}>Remove key</ActionButton> : null}
                      </div>
                    ) : <span className="text-xs text-muted-foreground">No key needed</span>}
                  </TD>
                  <TD>
                    {p.enabled ? (
                      <ActionForm action={toggleProviderAction.bind(null, p.info.id, false)} success="Disabled"><SubmitButton size="sm" variant="outline">Disable</SubmitButton></ActionForm>
                    ) : (
                      <ActionForm action={toggleProviderAction.bind(null, p.info.id, true)} success="Enabled">
                        <div className="grid gap-1">
                          {p.info.cost === "paid" ? <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" name="approve_paid" /> I approve paid usage up to the cap</label> : null}
                          <SubmitButton size="sm">Enable</SubmitButton>
                        </div>
                      </ActionForm>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}
