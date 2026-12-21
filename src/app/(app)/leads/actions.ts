"use server";
import { act, type ActionResult } from "@/lib/action";
import Papa from "papaparse";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { fstr, fuuid } from "@/lib/form";
import { domainFromUrl, isGenericEmail, isValidEmailSyntax, normalizeCompanyName, normalizeWebsite, splitName } from "@/lib/normalize";
import { computeAndSaveScore } from "@/lib/jobs/handlers/discovery";

const pick = (row: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) {
    const hit = Object.keys(row).find((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_") === k);
    if (hit && row[hit]?.trim()) return row[hit].trim();
  }
  return null;
};

export async function importCsvAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const businessId = fuuid(fd, "business_id");
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose a CSV file.");
    if (file.size > 5_000_000) throw new Error("CSV must be under 5 MB.");
    const enrich = fd.get("enrich") === "on";
    const parsed = Papa.parse<Record<string, string>>(await file.text(), { header: true, skipEmptyLines: true });
    if (parsed.errors.length && !parsed.data.length) throw new Error(`CSV error: ${parsed.errors[0].message}`);
    let companies = 0, people = 0, contacts = 0, skipped = 0;
    for (const row of parsed.data.slice(0, 5000)) {
      const name = pick(row, "company", "company_name", "name", "organisation", "organization");
      if (!name) { skipped++; continue; }
      const website = normalizeWebsite(pick(row, "website", "url", "domain", "site"));
      const domain = domainFromUrl(website);
      const base = {
        business_id: businessId, name, normalized_name: normalizeCompanyName(name), website, domain,
        city: pick(row, "city", "town"), country: pick(row, "country", "country_code")?.toUpperCase().slice(0, 2) ?? null,
        industry: pick(row, "industry", "sector", "category"), description: pick(row, "description", "notes"),
        postcode: pick(row, "postcode", "zip", "postal_code"), phone: pick(row, "phone", "telephone", "company_phone"),
        discovery_source: "csv", discovery_query: file.name, sources: [{ source: "csv", file: file.name }],
      };
      let companyId: string | null = null;
      const ins = await db().from("companies").insert(base).select("id").single();
      if (ins.data) { companyId = ins.data.id; companies++; }
      else if (ins.error?.code === "23505") {
        const ex = domain
          ? await db().from("companies").select("id").eq("business_id", businessId).eq("domain", domain).maybeSingle()
          : await db().from("companies").select("id").eq("business_id", businessId).eq("normalized_name", base.normalized_name).limit(1).maybeSingle();
        companyId = ex.data?.id ?? null;
      } else if (ins.error) throw new Error(ins.error.message);
      if (!companyId) { skipped++; continue; }

      const fullName = pick(row, "contact_name", "full_name", "person", "first_name") && (pick(row, "contact_name", "full_name", "person") ?? `${pick(row, "first_name") ?? ""} ${pick(row, "last_name") ?? ""}`.trim());
      let dmId: string | null = null;
      if (fullName && fullName.split(/\s+/).length >= 1) {
        const parts = splitName(fullName);
        const ex = await db().from("decision_makers").select("id").eq("company_id", companyId).ilike("full_name", parts.display).maybeSingle();
        dmId = ex.data?.id ?? (await db().from("decision_makers").insert({
          business_id: businessId, company_id: companyId, full_name: parts.display, first_name: parts.first, last_name: parts.last,
          title: pick(row, "title", "job_title", "position", "role"), profile_url: pick(row, "linkedin", "profile_url", "linkedin_url"),
          source: "csv", confidence: 0.9,
        }).select("id").single()).data?.id ?? null;
        if (dmId && !ex.data) people++;
      }
      let contactId: string | null = null;
      const email = pick(row, "email", "email_address", "contact_email")?.toLowerCase() ?? null;
      if (email && isValidEmailSyntax(email)) {
        const c = await db().from("contacts").insert({
          business_id: businessId, company_id: companyId, decision_maker_id: dmId, contact_type: "email", value: email,
          is_generic: isGenericEmail(email), source: "csv", confidence: 0.9,
        }).select("id").single();
        contactId = c.data?.id ?? (await db().from("contacts").select("id").eq("business_id", businessId).eq("contact_type", "email").eq("value", email).maybeSingle()).data?.id ?? null;
        if (c.data) { contacts++; await enqueue({ type: "contact.verify", businessId, payload: { contact_id: c.data.id }, idempotencyKey: `verify:${c.data.id}` }); }
      }
      const lead = await db().from("leads").upsert({ business_id: businessId, company_id: companyId, decision_maker_id: dmId, primary_contact_id: contactId }, { onConflict: "business_id,company_id,decision_maker_id" }).select("id").single();
      if (lead.data) await enqueue({ type: "lead.score", businessId, payload: { lead_id: lead.data.id }, runAt: new Date(Date.now() + 60_000) });
      if (enrich && ins.data) await enqueue({ type: "company.enrich", businessId, payload: { company_id: companyId }, idempotencyKey: `enrich:${companyId}` });
    }
    await logActivity({ businessId, actor: "owner", action: "csv.imported", details: { file: file.name, companies, people, contacts, skipped } });
    revalidatePath("/leads");
    return `Imported ${companies} companies, ${people} people, ${contacts} emails (${skipped} rows skipped)`;
  });
}

export async function setLeadStatusAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const status = fstr(fd, "status");
    const allowed = ["new", "qualified", "disqualified", "won", "lost", "do_not_contact"];
    if (!status || !allowed.includes(status)) throw new Error("Invalid status");
    const r = await db().from("leads").update({ status, notes: fstr(fd, "notes") }).eq("id", id).select("business_id, primary_contact_id").single();
    if (r.error) throw new Error(r.error.message);
    if (status === "do_not_contact" && r.data.primary_contact_id) {
      const c = await db().from("contacts").select("value").eq("id", r.data.primary_contact_id).single();
      if (c.data) await db().from("suppression_list").insert({ business_id: r.data.business_id, email: c.data.value, reason: "manual", source: "lead page" });
    }
    await logActivity({ businessId: r.data.business_id, actor: "owner", action: "lead.status", entityType: "lead", entityId: id, details: { status } });
    revalidatePath(`/leads/${id}`);
  });
}

export async function rescoreLeadAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const l = await db().from("leads").select("business_id").eq("id", id).single();
    if (l.error) throw new Error(l.error.message);
    const r = await computeAndSaveScore(l.data.business_id, id);
    revalidatePath(`/leads/${id}`);
    return `Score ${r.total}`;
  });
}

export async function researchLeadAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const l = await db().from("leads").select("business_id").eq("id", id).single();
    if (l.error) throw new Error(l.error.message);
    await enqueue({ type: "prospect.research", businessId: l.data.business_id, payload: { lead_id: id, force: true }, priority: 6 });
    revalidatePath(`/leads/${id}`);
    return "Research queued";
  });
}

export async function enrichCompanyAction(companyId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = await db().from("companies").select("business_id").eq("id", companyId).single();
    if (c.error) throw new Error(c.error.message);
    await enqueue({ type: "company.enrich", businessId: c.data.business_id, payload: { company_id: companyId }, idempotencyKey: `enrich:${companyId}:${Date.now()}`, priority: 6 });
    return "Enrichment queued";
  });
}

export async function addPersonAction(companyId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = await db().from("companies").select("business_id").eq("id", companyId).single();
    if (c.error) throw new Error(c.error.message);
    const businessId = c.data.business_id;
    const name = fstr(fd, "full_name");
    if (!name) throw new Error("Name is required");
    const parts = splitName(name);
    const dm = await db().from("decision_makers").insert({
      business_id: businessId, company_id: companyId, full_name: parts.display, first_name: parts.first, last_name: parts.last,
      title: fstr(fd, "title"), profile_url: fstr(fd, "profile_url"), source: "manual", source_url: fstr(fd, "source_url"), confidence: 1,
    }).select("id").single();
    if (dm.error) throw new Error(dm.error.message);
    const email = fstr(fd, "email")?.toLowerCase() ?? null;
    let contactId: string | null = null;
    if (email) {
      if (!isValidEmailSyntax(email)) throw new Error("Email address is not valid");
      const ct = await db().from("contacts").insert({ business_id: businessId, company_id: companyId, decision_maker_id: dm.data.id, contact_type: "email", value: email, is_generic: isGenericEmail(email), source: "manual", source_url: fstr(fd, "source_url"), confidence: 1 }).select("id").single();
      if (ct.error) throw new Error(ct.error.message);
      contactId = ct.data.id;
      await enqueue({ type: "contact.verify", businessId, payload: { contact_id: contactId }, idempotencyKey: `verify:${contactId}` });
    }
    const lead = await db().from("leads").upsert({ business_id: businessId, company_id: companyId, decision_maker_id: dm.data.id, primary_contact_id: contactId }, { onConflict: "business_id,company_id,decision_maker_id" }).select("id").single();
    if (lead.data) await computeAndSaveScore(businessId, lead.data.id);
    revalidatePath("/contacts");
    return "Person added";
  });
}

export async function verifyContactAction(contactId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = await db().from("contacts").select("business_id").eq("id", contactId).single();
    if (c.error) throw new Error(c.error.message);
    await enqueue({ type: "contact.verify", businessId: c.data.business_id, payload: { contact_id: contactId, force: true }, priority: 6 });
    return "Verification queued";
  });
}
