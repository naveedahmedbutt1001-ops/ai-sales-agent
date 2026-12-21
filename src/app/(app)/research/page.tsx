import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { ActionButton } from "@/components/app/action-form";
import { JobStatus } from "@/components/app/job-status";
import { fmtDate } from "@/lib/utils";
import { analyzeBusinessAction, researchCompetitorsAction } from "../businesses/actions";

export default async function ResearchPage() {
  await requireOwner();
  const [all, selected] = await Promise.all([listBusinesses(), selectedBusinessId()]);
  const businesses = selected ? all.filter((b) => b.id === selected) : all;
  const reports = (await db().from("research_reports").select("id, business_id, report_type, status, title, summary, updated_at, sources").in("business_id", businesses.map((b) => b.id).concat(["00000000-0000-0000-0000-000000000000"])).order("updated_at", { ascending: false }).limit(60)).data ?? [];
  const comps = (await db().from("competitors").select("business_id")).data ?? [];
  return (
    <>
      <PageHeader title="Market Research" description="Website intelligence and competitor research per business. Reports are cached and only re-crawled when you refresh them." />
      {!businesses.length ? <EmptyState title="No businesses" description="Create a business first." /> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {businesses.map((b) => {
            const intel = reports.find((r) => r.business_id === b.id && r.report_type === "business_intelligence");
            const comp = reports.find((r) => r.business_id === b.id && r.report_type === "competitor");
            return (
              <Card key={b.id}>
                <CardHeader>
                  <CardTitle><Link href={`/businesses/${b.id}`} className="hover:underline">{b.name}</Link></CardTitle>
                  <CardDescription>{b.website ?? "No website set"}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span>Website analysis: {intel ? <><StatusBadge status={intel.status} /> <span className="text-muted-foreground">{fmtDate(intel.updated_at)} · {(intel.sources as unknown[])?.length ?? 0} pages</span></> : "not run"}</span>
                    <ActionButton size="sm" variant="outline" disabled={!b.website} action={analyzeBusinessAction.bind(null, b.id, Boolean(intel))} success="Queued">{intel ? "Refresh" : "Analyse"}</ActionButton>
                  </div>
                  {intel?.summary ? <p className="line-clamp-4 text-muted-foreground">{intel.summary}</p> : null}
                  <div className="flex items-center justify-between gap-2">
                    <span>Competitors: {comps.filter((c) => c.business_id === b.id).length} saved{comp ? <span className="text-muted-foreground"> · last run {fmtDate(comp.updated_at)}</span> : null}</span>
                    <ActionButton size="sm" variant="outline" action={researchCompetitorsAction.bind(null, b.id)} success="Queued">Research competitors</ActionButton>
                  </div>
                  {comp?.summary ? <p className="line-clamp-3 text-muted-foreground">{comp.summary}</p> : null}
                  <JobStatus businessId={b.id} types={["business.analyze", "business.competitors"]} limit={2} />
                  <Link className="text-primary hover:underline" href={`/businesses/${b.id}`}>Open full report →</Link>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
