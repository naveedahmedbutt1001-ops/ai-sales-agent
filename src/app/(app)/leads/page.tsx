import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { BusinessPicker } from "@/components/app/business-picker";
import { JobStatus } from "@/components/app/job-status";
import { one, relName } from "@/lib/utils";
import { importCsvAction } from "./actions";
import { ScorePill } from "@/components/app/score-pill";

const STATUSES = ["new", "qualified", "disqualified", "in_campaign", "contacted", "replied", "meeting", "won", "lost", "do_not_contact"];

type SP = Promise<{ status?: string; min?: string; company?: string; q?: string; page?: string }>;

export default async function LeadsPage({ searchParams }: { searchParams: SP }) {
  await requireOwner();
  const sp = await searchParams;
  const [businesses, selected] = await Promise.all([listBusinesses(), selectedBusinessId()]);
  const page = Math.max(1, Number(sp.page) || 1);
  const size = 50;
  let q = db().from("leads")
    .select("id, status, score, created_at, business_id, businesses(name), companies!inner(id, name, domain, website, city, country, industry), decision_makers(full_name, title), contacts:contacts!leads_business_id_primary_contact_id_fkey(value, verification_status, is_generic)", { count: "exact" })
    .order("score", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .range((page - 1) * size, page * size - 1);
  if (selected) q = q.eq("business_id", selected);
  if (sp.status && STATUSES.includes(sp.status)) q = q.eq("status", sp.status);
  if (sp.min && Number(sp.min) > 0) q = q.gte("score", Number(sp.min));
  if (sp.company && /^[0-9a-f-]{36}$/i.test(sp.company)) q = q.eq("company_id", sp.company);
  if (sp.q) q = q.ilike("companies.name", `%${sp.q.replace(/[%_]/g, "")}%`);
  const { data, count, error } = await q;
  const leads = data ?? [];
  const exportQs = new URLSearchParams({ ...(sp.status ? { status: sp.status } : {}), ...(sp.min ? { min: sp.min } : {}), ...(selected ? { business: selected } : {}) }).toString();
  const pages = Math.max(1, Math.ceil((count ?? 0) / size));
  const nav = (p: number) => `/leads?${new URLSearchParams({ ...Object.fromEntries(Object.entries(sp).filter(([, v]) => v)), page: String(p) }).toString()}`;

  return (
    <>
      <PageHeader
        title="Lead Database"
        description="Every company and decision-maker the agent has found, with a transparent 0–100 score. Nothing here is invented: each record links to where it came from."
        actions={<Button asChild variant="outline"><a href={`/api/export/leads?${exportQs}`}>Export CSV</a></Button>}
      />
      <div className="mb-4 grid gap-4 lg:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader><CardTitle>Filter</CardTitle></CardHeader>
          <CardContent>
            <form className="grid gap-3 md:grid-cols-[1fr_180px_120px_auto] md:items-end" action="/leads">
              <Field label="Company name"><Input name="q" defaultValue={sp.q ?? ""} placeholder="Search…" /></Field>
              <Field label="Status">
                <NativeSelect name="status" defaultValue={sp.status ?? ""}>
                  <option value="">Any</option>
                  {STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Min score"><Input name="min" type="number" min={0} max={100} defaultValue={sp.min ?? ""} /></Field>
              <Button type="submit" variant="secondary">Apply</Button>
            </form>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Import CSV</CardTitle>
            <CardDescription>Columns recognised: company, website, city, country, industry, contact_name (or first_name/last_name), title, email, phone.</CardDescription>
          </CardHeader>
          <CardContent>
            <ActionForm action={importCsvAction} resetOnSuccess className="grid gap-3">
              <BusinessPicker businesses={businesses} selected={selected} />
              <Input type="file" name="file" accept=".csv,text/csv" required />
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="enrich" /> Enrich imported companies (crawls their websites)</label>
              <SubmitButton>Import</SubmitButton>
            </ActionForm>
          </CardContent>
        </Card>
      </div>
      <div className="mb-4"><JobStatus businessId={selected} types={["company.enrich", "lead.score", "contact.verify", "prospect.research"]} limit={4} /></div>
      <Card>
        <CardHeader><CardTitle>{count ?? 0} leads</CardTitle></CardHeader>
        <CardContent>
          {error ? <p className="text-sm text-destructive">{error.message}</p> : null}
          {!leads.length ? <EmptyState title="No leads match" description="Run a Company Discovery search or import a CSV." /> : (
            <Table>
              <THead><TR><TH>Score</TH><TH>Company</TH><TH>Person</TH><TH>Email</TH>{!selected ? <TH>Business</TH> : null}<TH>Status</TH></TR></THead>
              <TBody>
                {leads.map((l) => {
                  const c = one(l.companies as unknown as { id: string; name: string; domain: string | null; city: string | null; country: string | null; industry: string | null });
                  const dm = one(l.decision_makers as unknown as { full_name: string; title: string | null } | null);
                  const ct = one(l.contacts as unknown as { value: string; verification_status: string; is_generic: boolean } | null);
                  return (
                    <TR key={l.id}>
                      <TD><ScorePill score={l.score} /></TD>
                      <TD><Link href={`/leads/${l.id}`} className="font-medium hover:underline">{c?.name}</Link><span className="block text-xs text-muted-foreground">{[c?.industry, c?.city, c?.country].filter(Boolean).join(" · ") || c?.domain || ""}</span></TD>
                      <TD>{dm ? <>{dm.full_name}<span className="block text-xs text-muted-foreground">{dm.title ?? ""}</span></> : <span className="text-muted-foreground">—</span>}</TD>
                      <TD>{ct ? <div className="flex flex-col gap-1"><span className="text-xs">{ct.value}</span><span className="flex gap-1"><StatusBadge status={ct.verification_status} />{ct.is_generic ? <Badge variant="outline">generic</Badge> : null}</span></div> : <span className="text-muted-foreground">—</span>}</TD>
                      {!selected ? <TD>{relName(l.businesses)}</TD> : null}
                      <TD><StatusBadge status={l.status} /></TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
          )}
          {pages > 1 ? (
            <div className="mt-4 flex items-center justify-between text-sm">
              {page > 1 ? <Link className="text-primary hover:underline" href={nav(page - 1)}>← Previous</Link> : <span />}
              <span className="text-muted-foreground">Page {page} of {pages}</span>
              {page < pages ? <Link className="text-primary hover:underline" href={nav(page + 1)}>Next →</Link> : <span />}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </>
  );
}
