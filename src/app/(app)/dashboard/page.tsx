import Link from "next/link";
import { CheckCircle2, Circle } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { totals } from "@/lib/analytics";
import { getSettings } from "@/lib/settings";
import { PageHeader, Stat, Notice, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { fmtDate, fmtNum, pct, nowMs } from "@/lib/utils";
import { SENDER_PROVIDERS } from "@/lib/senders";

export default async function DashboardPage() {
  await requireOwner();
  const [businesses, selected, settings] = await Promise.all([listBusinesses(), selectedBusinessId(), getSettings()]);
  const since30 = new Date(nowMs() - 30 * 86400_000);
  const t = await totals(selected, since30);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sc = (q: any) => (selected ? q.eq("business_id", selected) : q);
  const head = { count: "exact" as const, head: true };
  const [replies, awaiting, proposed, failedJobs, pendingSenders, calendars, gmail, cron, activity, active] = await Promise.all([
    sc(db().from("inbox_replies").select("id", head).in("status", ["new", "awaiting_approval"])),
    sc(db().from("campaigns").select("id", head).eq("status", "awaiting_approval")),
    sc(db().from("meetings").select("id", head).eq("status", "proposed")),
    sc(db().from("background_jobs").select("id", head).eq("status", "failed").gte("created_at", new Date(nowMs() - 7 * 86400_000).toISOString())),
    db().from("integrations").select("id", head).in("provider", [...SENDER_PROVIDERS]).eq("status", "pending_approval"),
    db().from("integrations").select("id", head).in("provider", ["google_calendar", "outlook_calendar"]).eq("status", "active"),
    db().from("integrations").select("id", head).in("provider", [...SENDER_PROVIDERS]).eq("status", "active"),
    db().from("application_settings").select("last_cron_at").eq("id", 1).single(),
    sc(db().from("activity_logs").select("id, actor, action, entity_type, created_at, business_id").order("created_at", { ascending: false }).limit(12)),
    sc(db().from("campaigns").select("id, name, status, business_id").in("status", ["active", "ready", "paused", "researching", "awaiting_approval"]).order("updated_at", { ascending: false }).limit(8)),
  ]);
  const icps = await sc(db().from("icp_segments").select("id", head).eq("status", "approved"));
  const cronOk = cron.data?.last_cron_at && nowMs() - new Date(cron.data.last_cron_at).getTime() < 5 * 60_000;
  const setup = [
    { done: businesses.length > 0, label: "Add a business", href: "/businesses/new" },
    { done: Boolean(process.env.ANTHROPIC_API_KEY), label: "Add the Claude API key to the server environment", href: "/integrations" },
    { done: Boolean(cronOk), label: "Scheduled processor running (Hostinger cron every minute)", href: "/jobs" },
    { done: (icps.count ?? 0) > 0, label: "Approve an ideal customer profile", href: "/icp" },
    { done: t.leads > 0 || (await db().from("leads").select("id", head)).count! > 0, label: "Discover companies or import a CSV", href: "/discovery" },
    { done: (gmail.count ?? 0) > 0, label: "Connect and approve a sender mailbox", href: "/integrations" },
    { done: (calendars.count ?? 0) > 0, label: "Connect a calendar (optional, for booking)", href: "/integrations" },
  ];
  const todo = [
    { n: replies.count ?? 0, label: "replies need your attention", href: "/inbox" },
    { n: awaiting.count ?? 0, label: "campaigns awaiting your approval", href: "/campaigns" },
    { n: proposed.count ?? 0, label: "meetings waiting for approval", href: "/meetings" },
    { n: pendingSenders.count ?? 0, label: "Senders waiting for approval", href: "/integrations" },
    { n: failedJobs.count ?? 0, label: "background jobs failed this week", href: "/jobs?status=failed" },
  ].filter((x) => x.n > 0);
  const bizName = new Map(businesses.map((b) => [b.id, b.name]));

  return (
    <>
      <PageHeader title={selected ? `Dashboard · ${bizName.get(selected) ?? ""}` : "Dashboard · all businesses"} description="Last 30 days. Switch business in the sidebar to focus on one." />
      {settings.global_emergency_stop ? <div className="mb-4"><Notice tone="error">Global emergency stop is on. No email will be sent. <Link className="underline" href="/settings">Settings</Link></Notice></div> : null}
      <div className="mb-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Leads added" value={fmtNum(t.leads)} hint={`${fmtNum(t.companies)} companies`} />
        <Stat label="Emails sent" value={fmtNum(t.sent)} />
        <Stat label="Reply rate" value={pct(t.replied, t.sent)} hint={`${t.replied} replies`} />
        <Stat label="Positive replies" value={t.positive} />
        <Stat label="Meetings booked" value={t.meetings} />
        <Stat label="AI spend" value={`$${fmtNum(t.aiCost, 2)}`} hint={`budget $${fmtNum(settings.monthly_ai_budget_usd, 0)}/mo`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Needs you</CardTitle></CardHeader>
          <CardContent>
            {!todo.length ? <p className="text-sm text-muted-foreground">Nothing waiting on you.</p> : <ul className="grid gap-2">{todo.map((x) => <li key={x.href}><Link className="flex items-center gap-2 hover:underline" href={x.href}><Badge variant="warning">{x.n}</Badge>{x.label}</Link></li>)}</ul>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Setup</CardTitle><CardDescription>{setup.filter((s) => s.done).length} of {setup.length} done</CardDescription></CardHeader>
          <CardContent>
            <ul className="grid gap-2 text-sm">{setup.map((s) => <li key={s.label}><Link href={s.href} className="flex items-start gap-2 hover:underline">{s.done ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <Circle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}<span className={s.done ? "text-muted-foreground" : ""}>{s.label}</span></Link></li>)}</ul>
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between"><CardTitle>Campaigns in progress</CardTitle><Button asChild size="sm" variant="outline"><Link href="/campaigns/new">New campaign</Link></Button></CardHeader>
          <CardContent>
            {!active.data?.length ? <EmptyState title="No campaigns in progress" /> : (
              <Table>
                <THead><TR><TH>Campaign</TH>{!selected ? <TH>Business</TH> : null}<TH>Status</TH></TR></THead>
                <TBody>{(active.data as { id: string; name: string; status: string; business_id: string }[]).map((c) => <TR key={c.id}><TD><Link className="hover:underline" href={`/campaigns/${c.id}`}>{c.name}</Link></TD>{!selected ? <TD>{bizName.get(c.business_id)}</TD> : null}<TD><Badge variant="secondary">{c.status.replace(/_/g, " ")}</Badge></TD></TR>)}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Recent activity</CardTitle></CardHeader>
          <CardContent>
            {!activity.data?.length ? <p className="text-sm text-muted-foreground">No activity yet.</p> : (
              <ul className="grid gap-2 text-sm">{(activity.data as { id: string; actor: string; action: string; created_at: string; business_id: string | null }[]).map((a) => <li key={a.id} className="flex flex-col"><span>{a.action.replace(/[._]/g, " ")} <span className="text-xs text-muted-foreground">by {a.actor}</span></span><span className="text-xs text-muted-foreground">{fmtDate(a.created_at)}{a.business_id && !selected ? ` · ${bizName.get(a.business_id) ?? ""}` : ""}</span></li>)}</ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
