import Link from "next/link";
import { notFound } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { PageHeader, Notice, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { EvidenceLink } from "@/components/app/evidence";
import { JobStatus } from "@/components/app/job-status";
import { ScorePill } from "@/components/app/score-pill";
import { fmtDate, relName } from "@/lib/utils";
import type { ScoreFactor } from "@/lib/scoring";
import { addPersonAction, enrichCompanyAction, rescoreLeadAction, researchLeadAction, setLeadStatusAction, verifyContactAction } from "../actions";

type Evidence = { fact?: string; source_url?: string; quote?: string };
type Opportunity = { opportunity?: string; relevance?: string; evidence_url?: string };

export default async function LeadPage({ params }: PageProps<"/leads/[id]">) {
  await requireOwner();
  const { id } = await params;
  const lead = (await db().from("leads").select("*, businesses(name), icp_segments(name)").eq("id", id).maybeSingle()).data;
  if (!lead) notFound();
  const [company, people, contacts, scores, research, campaigns, messages] = await Promise.all([
    db().from("companies").select("*").eq("id", lead.company_id).single(),
    db().from("decision_makers").select("*").eq("company_id", lead.company_id).order("confidence", { ascending: false }),
    db().from("contacts").select("*").eq("company_id", lead.company_id).order("created_at"),
    db().from("lead_scores").select("*").eq("lead_id", id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db().from("prospect_research").select("*").eq("lead_id", id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db().from("campaign_leads").select("id, status, current_step, stop_reason, campaigns(id, name, status)").eq("lead_id", id),
    db().from("email_messages").select("id, direction, subject, status, sent_at, received_at, created_at").in("campaign_lead_id", (await db().from("campaign_leads").select("id").eq("lead_id", id)).data?.map((r) => r.id) ?? ["00000000-0000-0000-0000-000000000000"]).order("created_at", { ascending: false }).limit(20),
  ]);
  const c = company.data!;
  const breakdown = (scores.data?.breakdown ?? []) as ScoreFactor[];
  const r = research.data;
  const evidence = (r?.evidence ?? []) as Evidence[];
  const opps = (r?.opportunities ?? []) as Opportunity[];
  const dm = people.data?.find((p) => p.id === lead.decision_maker_id);

  return (
    <>
      <PageHeader
        title={dm ? `${dm.full_name} · ${c.name}` : c.name}
        description={<>{relName(lead.businesses)} · {lead.icp_segments ? `ICP: ${relName(lead.icp_segments)}` : "no ICP segment"} · added {fmtDate(lead.created_at)}</>}
        actions={<>
          <ActionButton variant="outline" action={rescoreLeadAction.bind(null, id)}>Rescore</ActionButton>
          <ActionButton variant="outline" action={researchLeadAction.bind(null, id)}>Research prospect</ActionButton>
          <ActionButton variant="outline" action={enrichCompanyAction.bind(null, c.id)}>Re-enrich company</ActionButton>
        </>}
      />
      <div className="mb-4"><JobStatus businessId={lead.business_id} types={["prospect.research", "company.enrich", "contact.verify", "lead.score"]} limit={3} /></div>
      <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
        <div className="grid gap-4">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-3"><ScorePill score={lead.score} /><div><CardTitle>Lead score</CardTitle><CardDescription>{scores.data ? `Model ${scores.data.model_version} · ${fmtDate(scores.data.created_at)}` : "Not scored yet"}</CardDescription></div></div>
            </CardHeader>
            <CardContent>
              {!breakdown.length ? <p className="text-sm text-muted-foreground">No score yet. Click Rescore.</p> : (
                <Table>
                  <THead><TR><TH>Factor</TH><TH className="w-24">Points</TH><TH>Why</TH></TR></THead>
                  <TBody>
                    {breakdown.map((f) => (
                      <TR key={f.factor}>
                        <TD className="font-medium">{f.factor}{f.inferred ? <Badge variant="warning" className="ml-2">inferred</Badge> : null}</TD>
                        <TD className="tabular-nums">{f.score} / {f.max}</TD>
                        <TD className="text-muted-foreground">{f.reason}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>Prospect research</CardTitle><CardDescription>{r ? `Generated ${fmtDate(r.created_at)}. Every point links to its public source.` : "Not researched yet."}</CardDescription></CardHeader>
            <CardContent className="grid gap-4 text-sm">
              {!r ? <EmptyState title="No research yet" description="Click Research prospect. The agent reads the company's public website and records evidence with links." /> : <>
                {!r.sufficient_information ? <Notice tone="warning">Not enough public information was found to personalise confidently. Emails for this lead will stay generic rather than invent details.</Notice> : null}
                {r.summary ? <p>{r.summary}</p> : null}
                {r.business_model ? <p><span className="font-medium">Business model:</span> {r.business_model}</p> : null}
                {r.services_observed?.length ? <div className="flex flex-wrap gap-1">{r.services_observed.map((s: string) => <Badge key={s} variant="secondary">{s}</Badge>)}</div> : null}
                {opps.length ? <div><p className="mb-1 font-medium">Possible opportunities (inferred)</p><ul className="grid gap-1">{opps.map((o, i) => <li key={i}>• {o.opportunity} <span className="text-muted-foreground">{o.relevance}</span> <EvidenceLink url={o.evidence_url} /></li>)}</ul></div> : null}
                {evidence.length ? <div><p className="mb-1 font-medium">Evidence</p><ul className="grid gap-2">{evidence.map((e, i) => <li key={i} className="rounded-md border bg-muted/30 p-2">{e.fact}{e.quote ? <q className="mt-1 block text-xs italic text-muted-foreground">{e.quote}</q> : null} <EvidenceLink url={e.source_url} /></li>)}</ul></div> : null}
              </>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>People</CardTitle><CardDescription>Names come only from Companies House officer records, the company&apos;s own website, your CSV, or manual entry.</CardDescription></CardHeader>
            <CardContent className="grid gap-4">
              {!people.data?.length ? <p className="text-sm text-muted-foreground">No people found yet.</p> : (
                <Table>
                  <THead><TR><TH>Name</TH><TH>Title</TH><TH>Source</TH><TH>Confidence</TH></TR></THead>
                  <TBody>{people.data.map((p) => (
                    <TR key={p.id}><TD className="font-medium">{p.full_name}{p.id === lead.decision_maker_id ? <Badge className="ml-2">this lead</Badge> : null}</TD><TD>{p.title ?? "—"}</TD><TD><Badge variant="secondary">{p.source}</Badge> <EvidenceLink url={p.source_url} /></TD><TD className="tabular-nums">{Math.round(Number(p.confidence) * 100)}%</TD></TR>
                  ))}</TBody>
                </Table>
              )}
              <ActionForm action={addPersonAction.bind(null, c.id)} resetOnSuccess className="grid gap-3 rounded-lg border p-3 md:grid-cols-4 md:items-end">
                <Field label="Full name"><Input name="full_name" required /></Field>
                <Field label="Title"><Input name="title" /></Field>
                <Field label="Email (if published)"><Input name="email" type="email" /></Field>
                <Field label="Source URL"><Input name="source_url" type="url" /></Field>
                <SubmitButton className="md:col-span-4 md:w-fit">Add person</SubmitButton>
              </ActionForm>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>Contact details</CardTitle></CardHeader>
            <CardContent>
              {!contacts.data?.length ? <p className="text-sm text-muted-foreground">No published contact details found.</p> : (
                <Table>
                  <THead><TR><TH>Value</TH><TH>Verification</TH><TH>Source</TH><TH /></TR></THead>
                  <TBody>{contacts.data.map((ct) => (
                    <TR key={ct.id}>
                      <TD>{ct.value}{ct.id === lead.primary_contact_id ? <Badge className="ml-2">primary</Badge> : null}{ct.is_generic ? <Badge variant="outline" className="ml-1">generic</Badge> : null}</TD>
                      <TD><StatusBadge status={ct.verification_status} /><span className="block text-xs text-muted-foreground">{ct.verified_at ? fmtDate(ct.verified_at) : ""}</span></TD>
                      <TD><Badge variant="secondary">{ct.source}</Badge> <EvidenceLink url={ct.source_url} /></TD>
                      <TD className="text-right">{ct.contact_type === "email" ? <ActionButton size="sm" variant="ghost" action={verifyContactAction.bind(null, ct.id)}>Verify</ActionButton> : null}</TD>
                    </TR>
                  ))}</TBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="grid content-start gap-4">
          <Card>
            <CardHeader><CardTitle>Status</CardTitle></CardHeader>
            <CardContent>
              <ActionForm action={setLeadStatusAction.bind(null, id)} className="grid gap-3">
                <Field label="Status">
                  <NativeSelect name="status" defaultValue={["new", "qualified", "disqualified", "won", "lost", "do_not_contact"].includes(lead.status) ? lead.status : "new"}>
                    {["new", "qualified", "disqualified", "won", "lost", "do_not_contact"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
                  </NativeSelect>
                </Field>
                <p className="text-xs text-muted-foreground">Current: <StatusBadge status={lead.status} />. “Do not contact” also adds the email to the suppression list.</p>
                <Field label="Notes"><Textarea name="notes" defaultValue={lead.notes ?? ""} /></Field>
                <SubmitButton>Save</SubmitButton>
              </ActionForm>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Company</CardTitle></CardHeader>
            <CardContent className="grid gap-1.5 text-sm">
              {c.website ? <a href={c.website} target="_blank" rel="noreferrer" className="text-primary hover:underline">{c.domain}</a> : <span className="text-muted-foreground">No website found</span>}
              <Row k="Industry" v={c.industry} />
              <Row k="Location" v={[c.address, c.city, c.postcode, c.country].filter(Boolean).join(", ")} />
              <Row k="Size" v={c.company_size ?? (c.employee_count ? String(c.employee_count) : null)} />
              <Row k="Registry" v={c.registry_number ? `${c.registry_source} ${c.registry_number} (${c.registry_status ?? "?"})` : null} />
              <Row k="Incorporated" v={c.incorporated_on} />
              <Row k="Phone" v={c.phone} />
              <Row k="Found via" v={`${c.discovery_source}${c.discovery_query ? `: “${c.discovery_query}”` : ""}`} />
              <Row k="Website crawled" v={c.website_crawled_at ? fmtDate(c.website_crawled_at) : "never"} />
              {c.description ? <p className="mt-2 text-muted-foreground">{c.description}</p> : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Campaigns & emails</CardTitle></CardHeader>
            <CardContent className="grid gap-2 text-sm">
              {!campaigns.data?.length ? <p className="text-muted-foreground">Not in any campaign.</p> : campaigns.data.map((cl) => {
                const cp = cl.campaigns as unknown as { id: string; name: string; status: string };
                return <div key={cl.id} className="flex items-center justify-between gap-2"><Link className="hover:underline" href={`/campaigns/${cp.id}`}>{cp.name}</Link><StatusBadge status={cl.status} /></div>;
              })}
              {messages.data?.map((m) => <div key={m.id} className="flex items-center justify-between gap-2 border-t pt-2 text-xs"><span className="truncate">{m.direction === "inbound" ? "↩ " : "→ "}{m.subject}</span><StatusBadge status={m.status} /></div>)}
            </CardContent>
          </Card>
        </div>
      </div>
    </>
  );
}

function Row({ k, v }: { k: string; v: string | null | undefined }) {
  return <div className="flex justify-between gap-3"><span className="text-muted-foreground">{k}</span><span className="text-right">{v || "—"}</span></div>;
}
