import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { envStatus } from "@/lib/env";
import { googleConfigured, redirectUri } from "@/lib/google/oauth";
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
import {
  approveSenderAction, disableIntegrationAction, removeIntegrationAction, removeProviderKeyAction, saveProviderKeyAction,
  setProviderCapAction, testGmailAction, toggleProviderAction, updateSenderCapAction,
} from "./actions";

function Check({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b py-2 last:border-0">
      <div><p className="text-sm font-medium">{label}</p>{detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}</div>
      <Badge variant={ok ? "success" : "warning"}>{ok ? "configured" : "requires configuration"}</Badge>
    </div>
  );
}

export default async function IntegrationsPage({ searchParams }: PageProps<"/integrations">) {
  await requireOwner();
  const sp = await searchParams;
  const [oauth, providers, settings] = await Promise.all([
    db().from("integrations").select("id, provider, account_email, status, enabled, approved_at, daily_send_cap, last_sync_at, last_error, scopes, created_at").eq("kind", "oauth").order("created_at"),
    providerStates(),
    db().from("application_settings").select("last_cron_at, last_cron_summary").eq("id", 1).single(),
  ]);
  const env = envStatus();
  const gmail = (oauth.data ?? []).filter((i) => i.provider === "gmail");
  const cal = (oauth.data ?? []).filter((i) => i.provider === "google_calendar");
  const lastCron = settings.data?.last_cron_at ? new Date(settings.data.last_cron_at) : null;
  const cronHealthy = lastCron ? nowMs() - lastCron.getTime() < 10 * 60_000 : false;

  return (
    <>
      <PageHeader title="Integrations" description="Status is checked live. Nothing here is simulated: an integration is either configured and working, or clearly marked as needing configuration." />
      {typeof sp.error === "string" ? <div className="mb-4"><Notice tone="error">Google connection failed: {sp.error}</Notice></div> : null}
      {typeof sp.connected === "string" ? <div className="mb-4"><Notice tone="success">Connected {sp.connected.replace("_", " ")}. {sp.connected === "gmail" ? "Approve the sender identity below before it can send." : ""}</Notice></div> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Core configuration</CardTitle><CardDescription>Server environment variables (set in Hostinger, never in the browser).</CardDescription></CardHeader>
          <CardContent>
            <Check ok={env.ok} label="Supabase, owner, encryption, cron secret" detail={env.ok ? undefined : `Missing: ${env.missing.join(", ")}`} />
            <Check ok={claudeConfigured()} label="Claude API (ANTHROPIC_API_KEY)" detail="Required for analysis, ICPs, research, email writing and reply classification." />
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
            <CardTitle>Gmail sender identities</CardTitle>
            <CardDescription>Each identity must be approved before it can send. Daily caps protect deliverability; raising one needs approval.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {gmail.length === 0 ? <p className="text-sm text-muted-foreground">No Gmail accounts connected.</p> : null}
            {gmail.map((g) => (
              <div key={g.id} className="grid gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{g.account_email}</span>
                  <StatusBadge status={g.status} />
                </div>
                {g.last_error ? <p className="text-xs text-destructive">{g.last_error}</p> : null}
                <p className="text-xs text-muted-foreground">Last inbox sync: {fmtDate(g.last_sync_at)} · daily cap {g.daily_send_cap ?? "—"}</p>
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
                  <ActionButton size="sm" variant="outline" action={testGmailAction.bind(null, g.id)}>Test connection</ActionButton>
                  <Button size="sm" variant="outline" asChild><a href={`/api/oauth/google/start?purpose=gmail&hint=${encodeURIComponent(g.account_email ?? "")}`}>Reconnect</a></Button>
                  {g.status !== "disabled" ? <ActionButton size="sm" variant="ghost" action={disableIntegrationAction.bind(null, g.id)}>Disable</ActionButton> : null}
                  <ActionButton size="sm" variant="ghost" action={removeIntegrationAction.bind(null, g.id)} confirm="Remove this account? Its sent history stays.">Remove</ActionButton>
                </div>
              </div>
            ))}
            <Button asChild disabled={!googleConfigured()} variant={googleConfigured() ? "default" : "outline"}>
              <a href={googleConfigured() ? "/api/oauth/google/start?purpose=gmail" : "#"}>Connect a Gmail / Google Workspace account</a>
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Google Calendar</CardTitle><CardDescription>Used to check availability and create meetings after you approve them.</CardDescription></CardHeader>
          <CardContent className="grid gap-3">
            {cal.map((g) => (
              <div key={g.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                <span className="text-sm font-medium">{g.account_email}</span>
                <div className="flex items-center gap-2">
                  <StatusBadge status={g.status} />
                  <ActionButton size="sm" variant="ghost" action={removeIntegrationAction.bind(null, g.id)} confirm="Remove calendar connection?">Remove</ActionButton>
                </div>
                {g.last_error ? <p className="w-full text-xs text-destructive">{g.last_error}</p> : null}
              </div>
            ))}
            <Button asChild variant={googleConfigured() ? "default" : "outline"}><a href={googleConfigured() ? "/api/oauth/google/start?purpose=google_calendar" : "#"}>Connect Google Calendar</a></Button>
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
