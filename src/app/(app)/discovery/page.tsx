import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { BusinessPicker } from "@/components/app/business-picker";
import { JobStatus } from "@/components/app/job-status";
import { providerStates } from "@/lib/providers/registry";
import { fmtDate, relName } from "@/lib/utils";
import { startDiscoveryAction } from "./actions";

export default async function DiscoveryPage() {
  await requireOwner();
  const [businesses, selected, providers] = await Promise.all([listBusinesses(), selectedBusinessId(), providerStates()]);
  let segQ = db().from("icp_segments").select("id, name, business_id").eq("status", "approved");
  if (selected) segQ = segQ.eq("business_id", selected);
  let cQ = db().from("companies").select("id, name, website, domain, city, country, industry, discovery_source, icp_match, created_at, businesses(name)").order("created_at", { ascending: false }).limit(50);
  if (selected) cQ = cQ.eq("business_id", selected);
  const [segments, companies] = await Promise.all([segQ, cQ]);
  const sources = providers.filter((p) => p.info.kinds.includes("company_discovery") || p.info.kinds.includes("web_search"));
  return (
    <>
      <PageHeader title="Company Discovery" description="Describe the companies you want. The agent turns it into filters, searches real public sources, de-duplicates, then enriches each company in the background." />
      <Card className="mb-4">
        <CardHeader>
          <CardTitle>New search</CardTitle>
          <CardDescription className="flex flex-wrap gap-2">Sources: {sources.map((s) => <Badge key={s.info.id} variant={s.usable ? "success" : "secondary"}>{s.info.label}{s.usable ? "" : ` (${s.status.replace(/_/g, " ")})`}</Badge>)}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <ActionForm action={startDiscoveryAction} resetOnSuccess>
            <div className="grid gap-3 md:grid-cols-[200px_1fr_200px_110px_auto] md:items-end">
              <BusinessPicker businesses={businesses} selected={selected} />
              <Field label="What to find"><Input name="request" placeholder="Find 50 independent restaurants in London" required /></Field>
              <Field label="ICP segment (optional)">
                <NativeSelect name="icp_segment_id" defaultValue="">
                  <option value="">None</option>
                  {(segments.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Max"><Input name="limit" type="number" min={1} max={500} placeholder="auto" /></Field>
              <SubmitButton>Search</SubmitButton>
            </div>
          </ActionForm>
          <JobStatus businessId={selected} types={["discovery.run", "company.enrich"]} limit={6} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Recently discovered</CardTitle></CardHeader>
        <CardContent>
          {!companies.data?.length ? <EmptyState title="No companies yet" /> : (
            <Table>
              <THead><TR><TH>Company</TH>{!selected ? <TH>Business</TH> : null}<TH>Location</TH><TH>Industry</TH><TH>Source</TH><TH>ICP match</TH><TH>Found</TH></TR></THead>
              <TBody>
                {companies.data.map((c) => (
                  <TR key={c.id}>
                    <TD><Link className="font-medium hover:underline" href={`/leads?company=${c.id}`}>{c.name}</Link>{c.website ? <a className="block text-xs text-primary hover:underline" href={c.website} target="_blank" rel="noreferrer">{c.domain}</a> : <span className="block text-xs text-muted-foreground">no website</span>}</TD>
                    {!selected ? <TD>{relName(c.businesses)}</TD> : null}
                    <TD>{[c.city, c.country].filter(Boolean).join(", ") || "—"}</TD>
                    <TD className="max-w-[180px] truncate">{c.industry ?? "—"}</TD>
                    <TD><Badge variant="secondary">{c.discovery_source}</Badge></TD>
                    <TD className="tabular-nums">{c.icp_match ?? "—"}</TD>
                    <TD className="text-xs text-muted-foreground">{fmtDate(c.created_at)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}
