import { notFound } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { PageHeader, EmptyState, Notice } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBadge, Badge } from "@/components/ui/badge";
import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { JobStatus } from "@/components/app/job-status";
import { EvidenceLink } from "@/components/app/evidence";
import { BusinessFormFields } from "../business-form";
import { fmtDate } from "@/lib/utils";
import type { BusinessIntel } from "@/lib/ai/schemas";
import {
  addKnowledgeAction, analyzeBusinessAction, deleteBusinessAction, deleteKnowledgeAction, researchCompetitorsAction,
  saveReportEditAction, setBusinessStatusAction, updateBusinessAction,
} from "../actions";

export default async function BusinessPage({ params }: PageProps<"/businesses/[id]">) {
  await requireOwner();
  const { id } = await params;
  const res = await db().from("businesses").select("*").eq("id", id).maybeSingle();
  if (!res.data) notFound();
  const b = res.data;
  const [identities, reports, competitors, knowledge] = await Promise.all([
    db().from("integrations").select("id, account_email, status, provider").in("provider", ["gmail", "mailbox", "google_calendar", "outlook_calendar"]),
    db().from("research_reports").select("*").eq("business_id", id).eq("report_type", "business_intelligence").order("created_at", { ascending: false }).limit(1),
    db().from("competitors").select("*").eq("business_id", id).order("name"),
    db().from("business_knowledge").select("*").eq("business_id", id).order("created_at", { ascending: false }),
  ]);
  const report = reports.data?.[0];
  const intel = report?.status === "completed" ? (report.content as BusinessIntel) : null;

  return (
    <>
      <PageHeader
        title={b.name}
        description={<span className="flex items-center gap-2"><StatusBadge status={b.status} />{b.website ? <a className="text-primary hover:underline" href={b.website} target="_blank" rel="noreferrer">{b.website}</a> : "No website set"}</span>}
        actions={
          <ActionButton variant="outline" action={setBusinessStatusAction.bind(null, id, b.status === "active" ? "archived" : "active")}>
            {b.status === "active" ? "Archive" : "Restore"}
          </ActionButton>
        }
      />
      <Tabs defaultValue="profile">
        <TabsList>
          <TabsTrigger value="profile">Profile</TabsTrigger>
          <TabsTrigger value="intel">Business intelligence</TabsTrigger>
          <TabsTrigger value="competitors">Competitors ({competitors.data?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="knowledge">Knowledge base ({knowledge.data?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="danger">Delete</TabsTrigger>
        </TabsList>

        <TabsContent value="profile">
          <Card><CardContent className="pt-5">
            <ActionForm action={updateBusinessAction.bind(null, id)} success="Business saved">
              <BusinessFormFields b={b} identities={identities.data ?? []} />
            </ActionForm>
          </CardContent></Card>
        </TabsContent>

        <TabsContent value="intel" className="grid gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Website analysis</CardTitle>
              <CardDescription>
                Crawls the homepage, service, about, pricing and case study pages, then Claude writes a structured report.
                Results are cached; a refresh re-crawls only when you ask.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3">
              <div className="flex flex-wrap gap-2">
                <ActionButton action={analyzeBusinessAction.bind(null, id, false)} disabled={!b.website} success="Analysis queued">
                  {report ? "Analyse (use cache)" : "Analyse website"}
                </ActionButton>
                {report ? <ActionButton variant="outline" action={analyzeBusinessAction.bind(null, id, true)} success="Fresh analysis queued">Refresh (re-crawl)</ActionButton> : null}
              </div>
              <JobStatus businessId={id} types={["business.analyze"]} limit={3} />
            </CardContent>
          </Card>
          {report?.status === "failed" ? <Notice tone="error">Last analysis failed: {report.error}</Notice> : null}
          {intel ? <IntelReport intel={intel} report={report} /> : !report ? <EmptyState title="No analysis yet" description="Add the website on the Profile tab, then run the analysis." /> : null}
        </TabsContent>

        <TabsContent value="competitors" className="grid gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Competitor research</CardTitle>
              <CardDescription>Uses your web search provider (Tavily or Firecrawl) to find competitors, then reads their sites.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3">
              <div><ActionButton action={researchCompetitorsAction.bind(null, id)} success="Competitor research queued">Research competitors</ActionButton></div>
              <JobStatus businessId={id} types={["business.competitors"]} limit={3} />
            </CardContent>
          </Card>
          {(competitors.data ?? []).length === 0 ? <EmptyState title="No competitors saved" /> : (
            <div className="grid gap-3 md:grid-cols-2">
              {competitors.data!.map((c) => (
                <Card key={c.id}>
                  <CardHeader>
                    <CardTitle className="text-sm">{c.name} {c.website ? <a className="ml-1 text-xs font-normal text-primary hover:underline" href={c.website} target="_blank" rel="noreferrer">{c.domain}</a> : null}</CardTitle>
                    <CardDescription>{c.positioning}</CardDescription>
                  </CardHeader>
                  <CardContent className="grid gap-2 text-sm">
                    {c.strengths?.length ? <p><span className="font-medium">Strengths:</span> {c.strengths.join("; ")}</p> : null}
                    {c.weaknesses?.length ? <p><span className="font-medium">Weaknesses:</span> {c.weaknesses.join("; ")}</p> : null}
                    <EvidenceLink url={c.source_url} />
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="knowledge" className="grid gap-4">
          <Card>
            <CardHeader><CardTitle>Add knowledge</CardTitle><CardDescription>Facts the outreach writer may use: offers, FAQs, case studies, proof points.</CardDescription></CardHeader>
            <CardContent>
              <ActionForm action={addKnowledgeAction.bind(null, id)} resetOnSuccess success="Added">
                <div className="grid gap-3 md:grid-cols-3">
                  <Field label="Type">
                    <NativeSelect name="kind" defaultValue="note">
                      {["service", "product", "pricing", "faq", "case_study", "customer_problem", "target_customer", "note"].map((k) => <option key={k} value={k}>{k.replace("_", " ")}</option>)}
                    </NativeSelect>
                  </Field>
                  <Field label="Title" className="md:col-span-2"><Input name="title" required /></Field>
                  <Field label="Content" className="md:col-span-3"><Textarea name="content" rows={4} required /></Field>
                  <Field label="Source URL (optional)" className="md:col-span-2"><Input name="source_url" type="url" /></Field>
                  <div className="flex items-end"><SubmitButton>Add</SubmitButton></div>
                </div>
              </ActionForm>
            </CardContent>
          </Card>
          {(knowledge.data ?? []).map((k) => (
            <Card key={k.id}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">{k.title} <Badge variant="secondary" className="ml-2">{k.kind}</Badge></CardTitle>
                  <ActionButton size="sm" variant="ghost" action={deleteKnowledgeAction.bind(null, id, k.id)} confirm="Delete this entry?">Delete</ActionButton>
                </div>
              </CardHeader>
              <CardContent className="whitespace-pre-wrap text-sm">{k.content} {k.source_url ? <EvidenceLink url={k.source_url} /> : null}</CardContent>
            </Card>
          ))}
        </TabsContent>

        <TabsContent value="danger">
          <Card className="border-destructive/40">
            <CardHeader>
              <CardTitle>Delete business</CardTitle>
              <CardDescription>Permanently deletes this business and every lead, campaign, email and report that belongs to it. Archive instead if you may need it later.</CardDescription>
            </CardHeader>
            <CardContent>
              <ActionForm action={deleteBusinessAction.bind(null, id)} confirm="This cannot be undone. Delete permanently?">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label={`Type "${b.name}" to confirm`}><Input name="confirm_name" required /></Field>
                  <SubmitButton variant="destructive">Delete permanently</SubmitButton>
                </div>
              </ActionForm>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </>
  );
}

function IntelReport({ intel, report }: { intel: BusinessIntel; report: { id: string; summary: string | null; updated_at: string; manually_edited: boolean; sources: { url: string }[]; content: unknown } }) {
  const section = (title: string, items: { text: string; url?: string | null }[]) =>
    items.length ? (
      <Card>
        <CardHeader><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
        <CardContent><ul className="grid gap-1.5 text-sm">{items.map((i, n) => <li key={n}>• {i.text} {i.url !== undefined ? <EvidenceLink url={i.url} /> : null}</li>)}</ul></CardContent>
      </Card>
    ) : null;
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Summary</CardTitle>
          <CardDescription>Updated {fmtDate(report.updated_at)}{report.manually_edited ? " · manually edited" : ""} · {report.sources?.length ?? 0} pages read</CardDescription>
        </CardHeader>
        <CardContent className="text-sm whitespace-pre-wrap">{report.summary ?? intel.summary}</CardContent>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {section("Services and products", intel.offerings.map((o) => ({ text: `${o.name}: ${o.description}`, url: o.evidence_url })))}
        {section("Target customers", intel.target_customers.map((o) => ({ text: `${o.segment}: ${o.why}`, url: o.evidence_url })))}
        {section("Customer problems", intel.customer_problems.map((o) => ({ text: o.problem, url: o.evidence_url })))}
        {section("Unique selling points", intel.unique_selling_points.map((o) => ({ text: o.point, url: o.evidence_url })))}
        {section("Pricing", intel.pricing_observations.map((o) => ({ text: o.observation, url: o.evidence_url })))}
        {section("Case studies", intel.case_studies.map((o) => ({ text: `${o.title}${o.outcome ? ` — ${o.outcome}` : ""}`, url: o.evidence_url })))}
        {section("Potential markets (AI suggestion)", intel.potential_markets.map((o) => ({ text: `${o.market}: ${o.rationale}` })))}
        {section("Gaps and unknowns", intel.gaps_and_unknowns.map((t) => ({ text: t })))}
      </div>
      <Card>
        <CardHeader><CardTitle className="text-sm">Edit report</CardTitle><CardDescription>Correct anything the AI got wrong. Edits are kept and used by the other agents.</CardDescription></CardHeader>
        <CardContent>
          <ActionForm action={saveReportEditAction.bind(null, report.id)} success="Report saved">
            <div className="grid gap-3">
              <Field label="Summary"><Textarea name="summary" rows={4} defaultValue={report.summary ?? intel.summary} /></Field>
              <Field label="Full report (JSON)"><Textarea name="content" rows={14} className="font-mono text-xs" defaultValue={JSON.stringify(report.content, null, 2)} /></Field>
              <div><SubmitButton>Save edits</SubmitButton></div>
            </div>
          </ActionForm>
        </CardContent>
      </Card>
    </div>
  );
}
