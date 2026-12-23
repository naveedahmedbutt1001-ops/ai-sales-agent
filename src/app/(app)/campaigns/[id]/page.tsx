import Link from "next/link";
import { notFound } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { getSettings } from "@/lib/settings";
import { PageHeader, Notice, Stat, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { EvidenceLink } from "@/components/app/evidence";
import { JobStatus } from "@/components/app/job-status";
import { ScorePill } from "@/components/app/score-pill";
import { fmtDate, one, pct, relName } from "@/lib/utils";
import { cn } from "@/lib/utils";
import { CampaignFields } from "../campaign-fields";
import { SENDER_PROVIDERS } from "@/lib/senders";
import {
  approveAllDraftsAction, approveCampaignAction, approveEmailAction, approveLimitAction, deleteCampaignAction, editEmailAction,
  emergencyStopAction, excludeLeadAction, launchCampaignAction, pauseCampaignAction, prepareCampaignAction, regenerateEmailAction,
  resumeCampaignAction, unapproveEmailAction, updateCampaignAction, updateStepAction,
} from "../actions";

type Msg = { id: string; step_number: number | null; subject: string | null; body_text: string | null; status: string; personalization_rationale: string | null; personalization_evidence: { fact?: string; source_url?: string }[]; cta: string | null; tone: string | null; sent_at: string | null; error: string | null; campaign_lead_id: string };

const TABS = [["emails", "Review emails"], ["leads", "Leads"], ["settings", "Settings"], ["activity", "Activity"]] as const;

export default async function CampaignPage({ params, searchParams }: PageProps<"/campaigns/[id]">) {
  await requireOwner();
  const { id } = await params;
  const sp = (await searchParams) as { tab?: string; filter?: string; page?: string };
  const tab = TABS.some(([k]) => k === sp.tab) ? sp.tab! : "emails";
  const c = (await db().from("campaigns").select("*, businesses(name), campaign_settings(*)").eq("id", id).maybeSingle()).data;
  if (!c) notFound();
  const s = one<Record<string, unknown>>(c.campaign_settings as unknown as Record<string, unknown>);
  const [stats, sender, seq, settings, counts] = await Promise.all([
    db().from("campaign_stats").select("*").eq("campaign_id", id).maybeSingle(),
    c.sender_integration_id ? db().from("integrations").select("account_email, status, daily_send_cap").eq("id", c.sender_integration_id).maybeSingle() : Promise.resolve({ data: null }),
    db().from("email_sequences").select("id, email_sequence_steps(*)").eq("campaign_id", id).maybeSingle(),
    getSettings(),
    db().from("email_messages").select("status").eq("campaign_id", id).eq("kind", "sequence").in("status", ["draft", "approved"]),
  ]);
  const st = (stats.data ?? {}) as Record<string, number>;
  const drafts = (counts.data ?? []).filter((m) => m.status === "draft").length;
  const approved = (counts.data ?? []).filter((m) => m.status === "approved").length;
  const steps = ((seq.data?.email_sequence_steps ?? []) as { id: string; step_number: number; delay_days: number; instructions: string | null; template_id: string | null }[]).sort((a, b) => a.step_number - b.step_number);
  const objectiveChanged = Boolean(c.approved_objective) && c.approved_objective !== c.objective;
  const isApproved = Boolean(c.approved_at) && !objectiveChanged;
  const limitPending = c.approved_daily_send_limit != null && c.daily_send_limit > c.approved_daily_send_limit;

  return (
    <>
      <PageHeader
        title={c.name}
        description={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={c.status} /> {relName(c.businesses)} · {c.objective}</span>}
        actions={<>
          {["draft", "awaiting_approval", "ready", "paused", "failed"].includes(c.status) ? <ActionButton variant="outline" action={prepareCampaignAction.bind(null, id)}>{st.leads ? "Add more leads" : "Prepare (find leads + draft emails)"}</ActionButton> : null}
          {!isApproved && (drafts + approved) > 0 ? <ActionButton action={approveCampaignAction.bind(null, id)} confirm={`Approve this campaign?\n\nObjective: ${c.objective}\nSender: ${sender.data?.account_email ?? "none"}\nDaily limit: ${c.daily_send_limit}`}>Approve campaign</ActionButton> : null}
          {limitPending ? <ActionButton variant="outline" action={approveLimitAction.bind(null, id)} confirm={`Raise the approved daily limit from ${c.approved_daily_send_limit} to ${c.daily_send_limit}?`}>Approve limit {c.daily_send_limit}/day</ActionButton> : null}
          {isApproved && ["ready", "awaiting_approval"].includes(c.status) ? <ActionButton action={launchCampaignAction.bind(null, id)} confirm={`Launch and start sending ${approved} approved email(s) to real people, at most ${c.approved_daily_send_limit}/day?`}>Launch</ActionButton> : null}
          {c.status === "active" ? <ActionButton variant="outline" action={pauseCampaignAction.bind(null, id)}>Pause</ActionButton> : null}
          {c.status === "paused" && c.launched_at ? <ActionButton action={resumeCampaignAction.bind(null, id)}>Resume</ActionButton> : null}
          {["active", "researching", "ready", "paused"].includes(c.status) ? <ActionButton variant="destructive" action={emergencyStopAction.bind(null, id)} confirm="Emergency stop: pause this campaign and cancel every queued job for it?">Emergency stop</ActionButton> : null}
        </>}
      />

      <div className="mb-4 grid gap-3">
        {settings.global_emergency_stop ? <Notice tone="error">Global emergency stop is on. Nothing will send until it is turned off in Settings.</Notice> : null}
        {c.status_reason ? <Notice tone={c.status === "failed" ? "error" : "warning"}>{c.status_reason}</Notice> : null}
        {objectiveChanged ? <Notice tone="warning">The objective changed since you approved it (was: “{c.approved_objective}”). Approve again to continue.</Notice> : null}
        {!c.sender_integration_id ? <Notice tone="warning">No sender identity chosen. Pick one under Settings.</Notice> : sender.data?.status !== "active" ? <Notice tone="warning">Sender {sender.data?.account_email} is {sender.data?.status?.replace(/_/g, " ")}. Approve it on the Integrations page.</Notice> : null}
        {limitPending ? <Notice tone="info">Daily limit raised to {c.daily_send_limit}; {c.approved_daily_send_limit}/day stays in force until you approve the increase.</Notice> : null}
        <JobStatus businessId={c.business_id} types={["campaign.prepare", "prospect.research", "email.generate", "email.send"]} limit={4} />
      </div>

      <div className="mb-4 grid gap-3 sm:grid-cols-4 lg:grid-cols-8">
        <Stat label="Leads" value={st.leads ?? 0} />
        <Stat label="Drafts" value={drafts} />
        <Stat label="Approved" value={approved} />
        <Stat label="Sent" value={st.sent ?? 0} />
        <Stat label="Replied" value={st.replied ?? 0} hint={pct(st.replied ?? 0, st.contacted ?? 0)} />
        <Stat label="Positive" value={st.positive ?? 0} />
        <Stat label="Bounced" value={st.bounced ?? 0} hint={pct(st.bounced ?? 0, st.contacted ?? 0)} />
        <Stat label="Meetings" value={st.meetings ?? 0} />
      </div>

      <nav className="mb-4 flex gap-1 border-b">
        {TABS.map(([k, label]) => <Link key={k} href={`/campaigns/${id}?tab=${k}`} className={cn("-mb-px border-b-2 px-3 py-2 text-sm", tab === k ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}>{label}</Link>)}
      </nav>

      {tab === "emails" ? <EmailsTab id={id} filter={sp.filter} page={Number(sp.page) || 1} drafts={drafts} autoFollowups={Boolean(s?.auto_send_followups)} /> : null}
      {tab === "leads" ? <LeadsTab id={id} /> : null}
      {tab === "settings" ? (
        <div className="grid gap-4">
          <Card>
            <CardHeader><CardTitle>Campaign settings</CardTitle></CardHeader>
            <CardContent>
              <ActionForm action={updateCampaignAction.bind(null, id)} className="grid gap-4">
                <SettingsFields businessId={c.business_id} c={c} s={s} />
                <SubmitButton className="w-fit">Save</SubmitButton>
              </ActionForm>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Sequence</CardTitle><CardDescription>Changes apply to emails generated afterwards. Regenerate drafts to use new instructions.</CardDescription></CardHeader>
            <CardContent className="grid gap-3">
              {steps.map((stp) => (
                <ActionForm key={stp.id} action={updateStepAction.bind(null, stp.id)} className="grid gap-3 rounded-lg border p-3 md:grid-cols-[80px_120px_1fr_auto] md:items-end">
                  <div className="text-sm font-medium">Step {stp.step_number}</div>
                  <Field label="Delay (days)"><Input name="delay_days" type="number" min={0} max={60} defaultValue={stp.delay_days} disabled={stp.step_number === 1} /></Field>
                  <Field label="Instructions"><Input name="instructions" defaultValue={stp.instructions ?? ""} /></Field>
                  <SubmitButton variant="outline">Save</SubmitButton>
                </ActionForm>
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Danger zone</CardTitle></CardHeader>
            <CardContent><ActionButton variant="destructive" action={deleteCampaignAction.bind(null, id)} confirm="Delete this campaign, its drafts and its history? This cannot be undone.">Delete campaign</ActionButton></CardContent>
          </Card>
        </div>
      ) : null}
      {tab === "activity" ? <ActivityTab id={id} /> : null}
    </>
  );
}

async function SettingsFields({ businessId, c, s }: { businessId: string; c: Record<string, unknown>; s: Record<string, unknown> | null }) {
  const [segments, senders] = await Promise.all([
    db().from("icp_segments").select("id, name").eq("business_id", businessId).eq("status", "approved"),
    db().from("integrations").select("id, account_email, status, daily_send_cap").in("provider", [...SENDER_PROVIDERS]).neq("status", "disabled").or(`business_id.is.null,business_id.eq.${businessId}`),
  ]);
  return <CampaignFields c={c} s={s} segments={segments.data ?? []} senders={senders.data ?? []} />;
}

async function EmailsTab({ id, filter, page, drafts, autoFollowups }: { id: string; filter?: string; page: number; drafts: number; autoFollowups: boolean }) {
  const size = 15;
  let q = db().from("campaign_leads")
    .select("id, status, stop_reason, current_step, next_send_at, leads(id, score, companies(name, domain), decision_makers(full_name, title)), contacts(value, verification_status, is_generic)", { count: "exact" })
    .eq("campaign_id", id).order("added_at").range((page - 1) * size, page * size - 1);
  if (filter === "drafted") q = q.eq("status", "drafted");
  if (filter === "active") q = q.eq("status", "active");
  const { data: cls, count } = await q;
  const ids = (cls ?? []).map((x) => x.id);
  const msgs = ids.length ? ((await db().from("email_messages").select("id, step_number, subject, body_text, status, personalization_rationale, personalization_evidence, cta, tone, sent_at, error, campaign_lead_id").in("campaign_lead_id", ids).eq("kind", "sequence").neq("status", "cancelled").order("step_number")).data ?? []) as Msg[] : [];
  const pages = Math.max(1, Math.ceil((count ?? 0) / size));
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {drafts > 0 ? <ActionButton action={approveAllDraftsAction.bind(null, id)} confirm={autoFollowups ? `Approve all ${drafts} draft emails (first emails and follow-ups)?` : "Approve all first emails? (Follow-ups need individual approval because automatic follow-ups are off.)"}>Approve all drafts</ActionButton> : null}
        <span className="text-sm text-muted-foreground">Show:</span>
        {[["", "All"], ["drafted", "Awaiting review"], ["active", "Sending"]].map(([k, l]) => <Link key={k} href={`/campaigns/${id}?tab=emails${k ? `&filter=${k}` : ""}`} className={cn("text-sm hover:underline", (filter ?? "") === k ? "font-medium" : "text-muted-foreground")}>{l}</Link>)}
      </div>
      {!cls?.length ? <EmptyState title="No leads in this campaign yet" description="Click “Prepare” to select leads that match, research each one and draft their emails. You review everything here before anything is sent." /> : cls.map((cl) => {
        const lead = one(cl.leads as unknown as { id: string; score: number | null; companies: { name: string; domain: string | null }; decision_makers: { full_name: string; title: string | null } | null });
        const ct = one(cl.contacts as unknown as { value: string; verification_status: string; is_generic: boolean } | null);
        const lm = msgs.filter((m) => m.campaign_lead_id === cl.id);
        const co = one(lead?.companies);
        const dm = one(lead?.decision_makers);
        return (
          <Card key={cl.id}>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <ScorePill score={lead?.score ?? null} />
                <div>
                  <CardTitle><Link className="hover:underline" href={`/leads/${lead?.id}`}>{dm ? `${dm.full_name}, ${co?.name}` : co?.name}</Link></CardTitle>
                  <CardDescription className="flex flex-wrap items-center gap-1">{ct?.value} {ct ? <StatusBadge status={ct.verification_status} /> : null}{ct?.is_generic ? <Badge variant="outline">generic</Badge> : null}{dm?.title ? ` · ${dm.title}` : ""}</CardDescription>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge status={cl.status} />
                {cl.stop_reason ? <span className="text-xs text-muted-foreground">{cl.stop_reason}</span> : null}
                {cl.status === "active" && cl.next_send_at ? <span className="text-xs text-muted-foreground">next: {fmtDate(cl.next_send_at)}</span> : null}
                {!["completed", "stopped", "excluded"].includes(cl.status) ? <ActionButton size="sm" variant="ghost" action={excludeLeadAction.bind(null, cl.id)} confirm="Remove this lead from the campaign?">Exclude</ActionButton> : null}
              </div>
            </CardHeader>
            <CardContent className="grid gap-3">
              {!lm.length ? <p className="text-sm text-muted-foreground">{cl.status === "researching" ? "Researching and drafting…" : "No emails drafted."}</p> : lm.map((m) => (
                <div key={m.id} className="rounded-lg border p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">Step {m.step_number}</span><StatusBadge status={m.status} />
                    {m.tone ? <Badge variant="outline">{m.tone}</Badge> : null}
                    {m.sent_at ? <span className="text-xs text-muted-foreground">sent {fmtDate(m.sent_at)}</span> : null}
                    {m.error ? <span className="text-xs text-destructive">{m.error}</span> : null}
                  </div>
                  {["draft", "approved"].includes(m.status) ? (
                    <ActionForm action={editEmailAction.bind(null, m.id)} className="grid gap-2">
                      <Input name="subject" defaultValue={m.subject ?? ""} aria-label="Subject" />
                      <Textarea name="body" defaultValue={m.body_text ?? ""} rows={Math.min(14, (m.body_text ?? "").split("\n").length + 2)} aria-label="Body" />
                      <div className="flex flex-wrap gap-2">
                        <SubmitButton size="sm" variant="outline">Save edits</SubmitButton>
                      </div>
                    </ActionForm>
                  ) : (
                    <div className="grid gap-1 text-sm"><p className="font-medium">{m.subject}</p><pre className="whitespace-pre-wrap font-sans text-muted-foreground">{m.body_text}</pre></div>
                  )}
                  {m.personalization_rationale || m.personalization_evidence?.length ? (
                    <div className="mt-2 rounded-md bg-muted/40 p-2 text-xs">
                      {m.personalization_rationale ? <p><span className="font-medium">Why this angle:</span> {m.personalization_rationale}</p> : null}
                      {m.cta ? <p><span className="font-medium">Call to action:</span> {m.cta}</p> : null}
                      {m.personalization_evidence?.map((e, i) => <p key={i}>• {e.fact} <EvidenceLink url={e.source_url} /></p>)}
                    </div>
                  ) : null}
                  {["draft", "approved"].includes(m.status) ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {m.status === "draft" ? <ActionButton size="sm" action={approveEmailAction.bind(null, m.id)}>Approve</ActionButton> : <ActionButton size="sm" variant="outline" action={unapproveEmailAction.bind(null, m.id)}>Unapprove</ActionButton>}
                      {m.status === "draft" ? (
                        <ActionForm action={regenerateEmailAction.bind(null, cl.id, m.step_number ?? 1)} className="flex items-center gap-2">
                          <NativeSelect name="tone" defaultValue={m.tone ?? "professional"} className="h-8 w-36">{["professional", "friendly", "direct", "consultative", "casual"].map((t) => <option key={t}>{t}</option>)}</NativeSelect>
                          <SubmitButton size="sm" variant="ghost">Regenerate</SubmitButton>
                        </ActionForm>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </CardContent>
          </Card>
        );
      })}
      {pages > 1 ? (
        <div className="flex items-center justify-between text-sm">
          {page > 1 ? <Link className="text-primary hover:underline" href={`/campaigns/${id}?tab=emails${filter ? `&filter=${filter}` : ""}&page=${page - 1}`}>← Previous</Link> : <span />}
          <span className="text-muted-foreground">Page {page} of {pages}</span>
          {page < pages ? <Link className="text-primary hover:underline" href={`/campaigns/${id}?tab=emails${filter ? `&filter=${filter}` : ""}&page=${page + 1}`}>Next →</Link> : <span />}
        </div>
      ) : null}
    </div>
  );
}

async function LeadsTab({ id }: { id: string }) {
  const { data } = await db().from("campaign_leads").select("id, status, current_step, next_send_at, stop_reason, hold, last_error, leads(id, companies(name)), contacts(value)").eq("campaign_id", id).order("added_at").limit(500);
  return (
    <Card>
      <CardContent className="pt-6">
        {!data?.length ? <EmptyState title="No leads yet" /> : (
          <Table>
            <THead><TR><TH>Lead</TH><TH>Email</TH><TH>Status</TH><TH>Step</TH><TH>Next send</TH><TH>Notes</TH></TR></THead>
            <TBody>{data.map((cl) => {
              const l = one(cl.leads as unknown as { id: string; companies: { name: string } });
              return (
                <TR key={cl.id}>
                  <TD><Link className="hover:underline" href={`/leads/${l?.id}`}>{one(l?.companies)?.name}</Link></TD>
                  <TD className="text-xs">{one(cl.contacts as unknown as { value: string })?.value}</TD>
                  <TD><StatusBadge status={cl.status} />{cl.hold ? <Badge variant="warning" className="ml-1">on hold</Badge> : null}</TD>
                  <TD className="tabular-nums">{cl.current_step}</TD>
                  <TD className="text-xs">{cl.next_send_at ? fmtDate(cl.next_send_at) : "—"}</TD>
                  <TD className="text-xs text-muted-foreground">{cl.stop_reason ?? cl.last_error ?? ""}</TD>
                </TR>
              );
            })}</TBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

async function ActivityTab({ id }: { id: string }) {
  const { data } = await db().from("activity_logs").select("id, actor, action, details, created_at").eq("entity_id", id).order("created_at", { ascending: false }).limit(100);
  return (
    <Card>
      <CardContent className="pt-6">
        {!data?.length ? <EmptyState title="No activity yet" /> : (
          <Table>
            <THead><TR><TH>When</TH><TH>Who</TH><TH>What</TH><TH>Details</TH></TR></THead>
            <TBody>{data.map((a) => <TR key={a.id}><TD className="text-xs">{fmtDate(a.created_at)}</TD><TD><Badge variant="secondary">{a.actor}</Badge></TD><TD>{a.action}</TD><TD className="max-w-[420px] truncate font-mono text-xs text-muted-foreground">{JSON.stringify(a.details)}</TD></TR>)}</TBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
