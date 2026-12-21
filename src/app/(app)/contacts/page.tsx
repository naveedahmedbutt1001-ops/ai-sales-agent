import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState, Stat } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton } from "@/components/app/action-form";
import { EvidenceLink } from "@/components/app/evidence";
import { one, relName } from "@/lib/utils";
import { verifyContactAction } from "../leads/actions";

const VSTATUS = ["unverified", "mx_found", "valid", "risky", "catch_all", "unknown", "invalid", "no_mx", "syntax_invalid"];

export default async function ContactsPage({ searchParams }: { searchParams: Promise<{ v?: string; q?: string; generic?: string }> }) {
  await requireOwner();
  const sp = await searchParams;
  const selected = await selectedBusinessId();
  let q = db().from("contacts")
    .select("id, value, contact_type, is_generic, source, source_url, verification_status, verified_at, confidence, business_id, businesses(name), companies(id, name), decision_makers(full_name, title)")
    .order("created_at", { ascending: false }).limit(200);
  if (selected) q = q.eq("business_id", selected);
  if (sp.v && VSTATUS.includes(sp.v)) q = q.eq("verification_status", sp.v);
  if (sp.generic === "personal") q = q.eq("is_generic", false);
  if (sp.q) q = q.ilike("value", `%${sp.q.replace(/[%_]/g, "")}%`);
  const counts = await Promise.all(["valid", "mx_found", "unverified", "invalid"].map(async (s) => {
    let c = db().from("contacts").select("id", { count: "exact", head: true }).eq("verification_status", s);
    if (selected) c = c.eq("business_id", selected);
    return [s, (await c).count ?? 0] as const;
  }));
  let pq = db().from("decision_makers").select("id", { count: "exact", head: true });
  if (selected) pq = pq.eq("business_id", selected);
  const peopleCount = (await pq).count ?? 0;
  const { data, error } = await q;

  return (
    <>
      <PageHeader title="People & Contacts" description="Decision-makers and the contact details published for them. The agent never guesses email patterns or invents addresses; “mx_found” means the domain accepts mail, not that the mailbox exists." />
      <div className="mb-4 grid gap-3 sm:grid-cols-5">
        <Stat label="People" value={peopleCount} />
        {counts.map(([s, n]) => <Stat key={s} label={s.replace("_", " ")} value={n} />)}
      </div>
      <Card className="mb-4">
        <CardContent className="pt-6">
          <form action="/contacts" className="grid gap-3 md:grid-cols-[1fr_200px_200px_auto] md:items-end">
            <Field label="Email contains"><Input name="q" defaultValue={sp.q ?? ""} /></Field>
            <Field label="Verification"><NativeSelect name="v" defaultValue={sp.v ?? ""}><option value="">Any</option>{VSTATUS.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}</NativeSelect></Field>
            <Field label="Type"><NativeSelect name="generic" defaultValue={sp.generic ?? ""}><option value="">All</option><option value="personal">Personal only</option></NativeSelect></Field>
            <Button type="submit" variant="secondary">Apply</Button>
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Contacts</CardTitle><CardDescription>Latest 200 matching. Add people from a lead&apos;s page.</CardDescription></CardHeader>
        <CardContent>
          {error ? <p className="text-sm text-destructive">{error.message}</p> : null}
          {!data?.length ? <EmptyState title="No contacts yet" description="Contacts appear when the agent finds published emails on company websites, or when you import or add them." /> : (
            <Table>
              <THead><TR><TH>Contact</TH><TH>Person</TH><TH>Company</TH>{!selected ? <TH>Business</TH> : null}<TH>Verification</TH><TH>Source</TH><TH /></TR></THead>
              <TBody>{data.map((ct) => {
                const co = one(ct.companies as unknown as { id: string; name: string });
                const dm = one(ct.decision_makers as unknown as { full_name: string; title: string | null } | null);
                return (
                  <TR key={ct.id}>
                    <TD>{ct.value}{ct.is_generic ? <Badge variant="outline" className="ml-1">generic</Badge> : null}</TD>
                    <TD>{dm ? <>{dm.full_name}<span className="block text-xs text-muted-foreground">{dm.title}</span></> : "—"}</TD>
                    <TD>{co ? <Link href={`/leads?company=${co.id}`} className="hover:underline">{co.name}</Link> : "—"}</TD>
                    {!selected ? <TD>{relName(ct.businesses)}</TD> : null}
                    <TD><StatusBadge status={ct.verification_status} /></TD>
                    <TD><Badge variant="secondary">{ct.source}</Badge> <EvidenceLink url={ct.source_url} /></TD>
                    <TD className="text-right">{ct.contact_type === "email" ? <ActionButton size="sm" variant="ghost" action={verifyContactAction.bind(null, ct.id)}>Verify</ActionButton> : null}</TD>
                  </TR>
                );
              })}</TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}
