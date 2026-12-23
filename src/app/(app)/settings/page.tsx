import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { getSettings } from "@/lib/settings";
import { SENDER_PROVIDERS } from "@/lib/senders";
import { listBusinesses } from "@/lib/business-context";
import { PageHeader, Notice, Stat } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { fmtDate, fmtNum } from "@/lib/utils";
import { addSuppressionAction, removeSuppressionAction, saveAiSettingsAction, setEmergencyStopAction } from "./actions";

const AGENT_LABELS: Record<string, string> = {
  business_intel: "Business intelligence", icp: "ICP generator", competitor_research: "Competitor research", discovery_parser: "Discovery request parser",
  person_extractor: "People extraction", prospect_research: "Prospect research", email_writer: "Email writer", reply_classifier: "Reply classifier",
  reply_drafter: "Reply drafter", command: "Command centre",
};

export default async function SettingsPage() {
  const owner = await requireOwner();
  const [s, businesses, senders] = await Promise.all([
    getSettings(), listBusinesses(true),
    db().from("integrations").select("id, account_email, status").in("provider", [...SENDER_PROVIDERS]).order("account_email").then((r) => r.data ?? []),
  ]);
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  const runs = (await db().from("agent_runs").select("agent, model, cost_usd, input_tokens, output_tokens, cache_read_tokens, status").gte("created_at", monthStart).limit(10000)).data ?? [];
  const spent = runs.reduce((a, r) => a + Number(r.cost_usd), 0);
  const byAgent = Object.entries(runs.reduce<Record<string, { n: number; cost: number; inT: number; outT: number; cached: number }>>((acc, r) => {
    const k = r.agent; acc[k] ??= { n: 0, cost: 0, inT: 0, outT: 0, cached: 0 };
    acc[k].n++; acc[k].cost += Number(r.cost_usd); acc[k].inT += r.input_tokens; acc[k].outT += r.output_tokens; acc[k].cached += r.cache_read_tokens; return acc;
  }, {})).sort((a, b) => b[1].cost - a[1].cost);
  const sup = (await db().from("suppression_list").select("id, email, domain, reason, source, created_at, business_id").order("created_at", { ascending: false }).limit(200)).data ?? [];
  const bizName = new Map(businesses.map((b) => [b.id, b.name]));
  const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY);
  const tiers = s.task_tiers as Record<string, string>;

  return (
    <>
      <PageHeader title="Settings" description={`Signed in as ${owner.email}. This is a single-owner app: public sign-ups are disabled.`} />
      <div className="grid gap-4">
        <Card className={s.global_emergency_stop ? "border-destructive" : undefined}>
          <CardHeader><CardTitle>Global emergency stop</CardTitle><CardDescription>Pauses every active campaign and cancels queued sends and bookings across all businesses.</CardDescription></CardHeader>
          <CardContent>
            {s.global_emergency_stop
              ? <div className="flex flex-wrap items-center gap-3"><Badge variant="destructive">ON</Badge><ActionButton variant="outline" action={setEmergencyStopAction.bind(null, false)} confirm="Turn off the emergency stop? Campaigns stay paused until you resume them.">Turn off</ActionButton></div>
              : <ActionButton variant="destructive" action={setEmergencyStopAction.bind(null, true)} confirm="Stop all sending now?">Stop everything</ActionButton>}
          </CardContent>
        </Card>

        <div className="grid gap-3 sm:grid-cols-4">
          <Stat label="AI spend this month" value={`$${fmtNum(spent, 2)}`} hint={`of $${fmtNum(s.monthly_ai_budget_usd, 2)} budget`} />
          <Stat label="AI calls this month" value={fmtNum(runs.length)} />
          <Stat label="Cached input tokens" value={fmtNum(runs.reduce((a, r) => a + r.cache_read_tokens, 0))} />
          <Stat label="Refused / over budget" value={runs.filter((r) => ["refused", "skipped_budget"].includes(r.status)).length} />
        </div>

        <Card>
          <CardHeader><CardTitle>AI models and cost control</CardTitle><CardDescription>Each task uses the tier you choose. Heavier reasoning (business analysis, ICP) defaults to the most capable model; classification and extraction use the cheapest. When the monthly budget is reached, AI jobs stop and show “over budget” instead of spending more.</CardDescription></CardHeader>
          <CardContent>
            {!hasAnthropic ? <div className="mb-4"><Notice tone="warning">ANTHROPIC_API_KEY is not set. AI features stay unavailable until it is added to the server environment.</Notice></div> : null}
            <ActionForm action={saveAiSettingsAction} className="grid gap-4">
              <div className="grid gap-3 md:grid-cols-3">
                {(["complex", "standard", "light"] as const).map((t) => <Field key={t} label={`${t[0].toUpperCase()}${t.slice(1)} model`}><Input name={`model_${t}`} defaultValue={s.models[t]} /></Field>)}
              </div>
              <div className="grid gap-3 md:grid-cols-5">
                {Object.keys(AGENT_LABELS).map((a) => (
                  <Field key={a} label={AGENT_LABELS[a]}>
                    <NativeSelect name={`tier_${a}`} defaultValue={tiers[a] ?? "standard"}>{["complex", "standard", "light"].map((t) => <option key={t}>{t}</option>)}</NativeSelect>
                  </Field>
                ))}
              </div>
              <div className="grid gap-3 md:grid-cols-5">
                <Field label="Monthly AI budget (USD)"><Input name="monthly_ai_budget_usd" type="number" step="0.01" min={0} defaultValue={s.monthly_ai_budget_usd} /></Field>
                <Field label="Max output tokens"><Input name="max_output_tokens" type="number" min={256} max={64000} defaultValue={s.max_output_tokens} /></Field>
                <Field label="Reuse research for (days)"><Input name="research_cache_days" type="number" min={1} defaultValue={s.research_cache_days} /></Field>
                <Field label="Reuse crawled pages for (days)"><Input name="crawl_cache_days" type="number" min={1} defaultValue={s.crawl_cache_days} /></Field>
                <Field label="Default time zone"><Input name="default_timezone" defaultValue={s.default_timezone} /></Field>
              </div>
              <Field label="Mailbox that sends meeting invites" hint="Used for every business. Only approved mailboxes can be chosen.">
                <NativeSelect name="invite_sender_integration_id" defaultValue={s.invite_sender_integration_id ?? ""} className="max-w-sm">
                  <option value="">Each business&apos;s own sending mailbox</option>
                  {senders.map((x) => <option key={x.id} value={x.id} disabled={x.status !== "active"}>{x.account_email}{x.status !== "active" ? ` (${String(x.status).replace(/_/g, " ")})` : ""}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Your meeting email" hint="Invited to every meeting for every business, so it lands in your own calendar (e.g. your Outlook address).">
                <Input name="meeting_owner_email" type="email" placeholder="you@company.com" defaultValue={s.meeting_owner_email ?? ""} className="max-w-sm" />
              </Field>
              <SubmitButton className="w-fit">Save</SubmitButton>
            </ActionForm>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>AI usage this month by task</CardTitle></CardHeader>
          <CardContent>
            {!byAgent.length ? <p className="text-sm text-muted-foreground">No AI calls yet this month.</p> : (
              <Table>
                <THead><TR><TH>Task</TH><TH>Calls</TH><TH>Input tokens</TH><TH>Cached</TH><TH>Output tokens</TH><TH>Cost</TH></TR></THead>
                <TBody>{byAgent.map(([a, v]) => <TR key={a}><TD>{AGENT_LABELS[a] ?? a}</TD><TD className="tabular-nums">{v.n}</TD><TD className="tabular-nums">{fmtNum(v.inT)}</TD><TD className="tabular-nums">{fmtNum(v.cached)}</TD><TD className="tabular-nums">{fmtNum(v.outT)}</TD><TD className="tabular-nums">${fmtNum(v.cost, 4)}</TD></TR>)}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Suppression list</CardTitle><CardDescription>Addresses and domains that are never emailed. Unsubscribes and bounces are added automatically.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <ActionForm action={addSuppressionAction} resetOnSuccess className="grid gap-3 md:grid-cols-[1fr_240px_auto] md:items-end">
              <Field label="Email or domain"><Input name="value" placeholder="name@example.com or example.com" /></Field>
              <Field label="Applies to">
                <NativeSelect name="business_id" defaultValue=""><option value="">All businesses</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</NativeSelect>
              </Field>
              <SubmitButton>Add</SubmitButton>
            </ActionForm>
            {!sup.length ? <p className="text-sm text-muted-foreground">Empty.</p> : (
              <Table>
                <THead><TR><TH>Email / domain</TH><TH>Scope</TH><TH>Reason</TH><TH>Added</TH><TH /></TR></THead>
                <TBody>{sup.map((x) => (
                  <TR key={x.id}>
                    <TD>{x.email ?? `@${x.domain}`}</TD><TD>{x.business_id ? bizName.get(x.business_id) ?? "—" : "All"}</TD><TD><Badge variant="secondary">{x.reason}</Badge></TD><TD className="text-xs">{fmtDate(x.created_at)}</TD>
                    <TD className="text-right"><ActionButton size="sm" variant="ghost" action={removeSuppressionAction.bind(null, x.id)} confirm={x.reason === "unsubscribe" ? "This person unsubscribed. Removing them may break email marketing law. Remove anyway?" : "Remove from suppression list?"}>Remove</ActionButton></TD>
                  </TR>
                ))}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
