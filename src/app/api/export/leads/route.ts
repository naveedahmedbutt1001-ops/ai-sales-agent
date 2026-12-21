import { NextResponse, type NextRequest } from "next/server";
import Papa from "papaparse";
import { ownerOrNull } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { one } from "@/lib/utils";

export const dynamic = "force-dynamic";
type R = Record<string, string | null>;

/** CSV export of leads (owner only). Filters: business, status, min. */
export async function GET(req: NextRequest) {
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  const sp = req.nextUrl.searchParams;
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < 20; page++) {
    let q = db().from("leads")
      .select("id, status, score, created_at, businesses(name), companies(name, website, city, country, industry, registry_number), decision_makers(full_name, title, source), contacts:contacts!leads_business_id_primary_contact_id_fkey(value, verification_status, source_url)")
      .order("score", { ascending: false, nullsFirst: false }).range(page * 1000, page * 1000 + 999);
    const biz = sp.get("business");
    if (biz && /^[0-9a-f-]{36}$/i.test(biz)) q = q.eq("business_id", biz);
    if (sp.get("status")) q = q.eq("status", sp.get("status")!);
    if (Number(sp.get("min")) > 0) q = q.gte("score", Number(sp.get("min")));
    const { data, error } = await q;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    for (const l of data ?? []) {
      const c = one<R>(l.companies as unknown as R) ?? {};
      const d = one<R>(l.decision_makers as unknown as R) ?? {};
      const ct = one<R>(l.contacts as unknown as R) ?? {};
      rows.push({
        business: one(l.businesses as unknown as { name: string })?.name, company: c.name, website: c.website, city: c.city, country: c.country,
        industry: c.industry, company_number: c.registry_number, person: d.full_name, title: d.title, person_source: d.source,
        email: ct.value, email_status: ct.verification_status, email_source: ct.source_url, score: l.score, status: l.status, added: l.created_at,
      });
    }
    if ((data?.length ?? 0) < 1000) break;
  }
  const csv = Papa.unparse(rows.length ? rows : [{ company: "" }], { escapeFormulae: true });
  return new NextResponse(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"` } });
}
