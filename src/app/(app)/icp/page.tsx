import { requireOwner } from "@/lib/auth";
import { relName } from "@/lib/utils";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { BusinessPicker } from "@/components/app/business-picker";
import { JobStatus } from "@/components/app/job-status";
import { EvidenceLink } from "@/components/app/evidence";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { deleteSegmentAction, discoverFromSegmentAction, generateIcpAction, setSegmentStatusAction, updateSegmentAction } from "./actions";

export default async function IcpPage() {
  await requireOwner();
  const [businesses, selected] = await Promise.all([listBusinesses(), selectedBusinessId()]);
  let q = db().from("icp_segments").select("*, businesses(name)").order("status").order("suitability_score", { ascending: false });
  if (selected) q = q.eq("business_id", selected);
  const { data: segments } = await q;
  return (
    <>
      <PageHeader title="ICP Builder" description="Claude proposes target segments from each business's profile and website analysis. Approve, edit or reject them; only approved segments drive discovery." />
      <Card className="mb-6">
        <CardHeader><CardTitle>Generate segments</CardTitle><CardDescription>e.g. “Identify the best customers for Tfix in the UK” or “Find industries likely to need POS software”.</CardDescription></CardHeader>
        <CardContent className="grid gap-3">
          <ActionForm action={generateIcpAction} resetOnSuccess>
            <div className="grid gap-3 md:grid-cols-[220px_1fr_auto] md:items-end">
              <BusinessPicker businesses={businesses} selected={selected} />
              <Field label="Request"><Input name="request" placeholder="Identify the best customers in the UK" /></Field>
              <SubmitButton>Generate</SubmitButton>
            </div>
          </ActionForm>
          <JobStatus businessId={selected} types={["icp.generate"]} limit={3} />
        </CardContent>
      </Card>
      {!segments?.length ? <EmptyState title="No segments yet" description="Analyse the business website first for better results, then generate segments." /> : (
        <div className="grid gap-4 xl:grid-cols-2">
          {segments.map((s) => (
            <Card key={s.id} className={s.status === "rejected" ? "opacity-60" : ""}>
              <CardHeader>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <CardTitle>{s.name}</CardTitle>
                    <CardDescription>{relName(s.businesses)} · {s.industry} · {s.geography} · {s.company_size}</CardDescription>
                  </div>
                  <div className="flex flex-col items-end gap-1"><StatusBadge status={s.status} /><Badge variant="outline">Suitability {s.suitability_score}</Badge></div>
                </div>
              </CardHeader>
              <CardContent className="grid gap-2 text-sm">
                <p>{s.rationale}</p>
                <p><span className="font-medium">Decision-makers:</span> {(s.decision_maker_titles ?? []).join(", ")}</p>
                <p><span className="font-medium">Needs:</span> {(s.business_needs ?? []).join("; ")}</p>
                {(s.evidence as { claim: string; source_url: string | null }[]).length ? (
                  <ul className="grid gap-1 text-xs text-muted-foreground">{(s.evidence as { claim: string; source_url: string | null }[]).map((e, i) => <li key={i}>• {e.claim} <EvidenceLink url={e.source_url} /></li>)}</ul>
                ) : null}
                <p className="text-xs text-muted-foreground">SIC: {(s.sic_codes ?? []).join(", ") || "—"} · Map tags: {((s.osm_tags as { key: string; value: string }[]) ?? []).map((t) => `${t.key}=${t.value}`).join(", ") || "—"}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {s.status !== "approved" ? <ActionButton size="sm" variant="success" action={setSegmentStatusAction.bind(null, s.id, "approved")}>Approve</ActionButton> : null}
                  {s.status !== "rejected" ? <ActionButton size="sm" variant="outline" action={setSegmentStatusAction.bind(null, s.id, "rejected")}>Reject</ActionButton> : null}
                  <Dialog>
                    <DialogTrigger asChild><Button size="sm" variant="outline">Edit</Button></DialogTrigger>
                    <DialogContent className="max-w-2xl">
                      <DialogTitle>Edit segment</DialogTitle>
                      <ActionForm action={updateSegmentAction.bind(null, s.id)}>
                        <div className="grid gap-3 md:grid-cols-2">
                          <Field label="Name"><Input name="name" defaultValue={s.name} /></Field>
                          <Field label="Industry"><Input name="industry" defaultValue={s.industry ?? ""} /></Field>
                          <Field label="Company type"><Input name="company_type" defaultValue={s.company_type ?? ""} /></Field>
                          <Field label="Geography"><Input name="geography" defaultValue={s.geography ?? ""} /></Field>
                          <Field label="Company size"><Input name="company_size" defaultValue={s.company_size ?? ""} /></Field>
                          <Field label="Suitability (0-100)"><Input name="suitability_score" type="number" defaultValue={s.suitability_score ?? 50} /></Field>
                          <Field label="Decision-maker titles" hint="Comma or line separated" className="md:col-span-2"><Textarea name="decision_maker_titles" defaultValue={(s.decision_maker_titles ?? []).join("\n")} /></Field>
                          <Field label="Business needs" className="md:col-span-2"><Textarea name="business_needs" defaultValue={(s.business_needs ?? []).join("\n")} /></Field>
                          <Field label="Search keywords"><Textarea name="search_keywords" defaultValue={(s.search_keywords ?? []).join("\n")} /></Field>
                          <Field label="UK SIC codes"><Textarea name="sic_codes" defaultValue={(s.sic_codes ?? []).join("\n")} /></Field>
                          <div><SubmitButton>Save</SubmitButton></div>
                        </div>
                      </ActionForm>
                    </DialogContent>
                  </Dialog>
                  <ActionButton size="sm" variant="ghost" action={deleteSegmentAction.bind(null, s.id)} confirm="Delete this segment?">Delete</ActionButton>
                  {s.status === "approved" ? (
                    <ActionForm action={discoverFromSegmentAction.bind(null, s.id)} className="ml-auto">
                      <div className="flex items-center gap-1"><Input name="limit" type="number" min={1} max={500} defaultValue={25} className="h-8 w-20" /><SubmitButton size="sm">Find companies</SubmitButton></div>
                    </ActionForm>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
