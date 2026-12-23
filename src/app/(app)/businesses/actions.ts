"use server";
import { act, type ActionResult } from "@/lib/action";
import { normalizeAvailability } from "@/lib/availability";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { slugify } from "@/lib/normalize";
import { logActivity } from "@/lib/activity";
import { enqueue } from "@/lib/jobs/queue";
import { selectBusinessAction } from "@/app/(app)/actions";
import { isSenderProvider } from "@/lib/senders";

const lines = (v: FormDataEntryValue | null) =>
  String(v ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const csv = (v: FormDataEntryValue | null) =>
  String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const str = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

const Schema = z.object({
  name: z.string().min(1).max(120),
  website: z.string().url().or(z.literal("")).nullable(),
  booking_link: z.string().url().or(z.literal("")).nullable(),
});

function parseForm(fd: FormData) {
  const base = Schema.parse({
    name: String(fd.get("name") ?? "").trim(),
    website: str(fd.get("website")) ?? "",
    booking_link: str(fd.get("booking_link")) ?? "",
  });
  const services = lines(fd.get("services")).map((l) => {
    const [name, ...rest] = l.split(":");
    return { name: name.trim(), description: rest.join(":").trim() || null };
  });
  const budget = str(fd.get("monthly_ai_budget_usd"));
  return {
    name: base.name,
    website: base.website || null,
    booking_link: base.booking_link || null,
    description: str(fd.get("description")),
    services,
    pricing: str(fd.get("pricing")),
    target_market: str(fd.get("target_market")),
    target_countries: csv(fd.get("target_countries")).map((c) => c.toUpperCase()),
    brand_voice: str(fd.get("brand_voice")),
    unique_selling_points: lines(fd.get("unique_selling_points")),
    competitive_advantages: lines(fd.get("competitive_advantages")),
    company_info: {
      legal_name: str(fd.get("legal_name")),
      registration_number: str(fd.get("registration_number")),
      founded: str(fd.get("founded")),
    },
    contact_details: { email: str(fd.get("contact_email")), phone: str(fd.get("contact_phone")) },
    postal_address: str(fd.get("postal_address")),
    sender_name: str(fd.get("sender_name")),
    sender_signature: str(fd.get("sender_signature")),
    timezone: str(fd.get("timezone")) ?? "Europe/London",
    monthly_ai_budget_usd: budget ? Number(budget) : null,
    default_sender_integration_id: str(fd.get("default_sender_integration_id")),
    calendar_integration_id: str(fd.get("calendar_integration_id")),
    meeting_invitees: invitees(fd.get("meeting_invitees")),
    booking_mode: fd.get("booking_mode") === "calendar" ? "calendar" : "email_invite",
    availability: availabilityFrom(fd),
  };
}

function availabilityFrom(fd: FormData) {
  const days = fd.getAll("avail_days").map(Number);
  if (!days.length) throw new Error("Pick at least one day available for meetings");
  const start = String(fd.get("avail_start") ?? "09:00"), end = String(fd.get("avail_end") ?? "17:00");
  if (!/^\d{2}:\d{2}/.test(start) || !/^\d{2}:\d{2}/.test(end) || end.slice(0, 5) <= start.slice(0, 5)) throw new Error("Meeting hours: 'Until' must be later than 'From'");
  return normalizeAvailability({
    days, start: start.slice(0, 5), end: end.slice(0, 5),
    duration: Number(fd.get("avail_duration") ?? 30), min_notice_hours: Number(fd.get("avail_notice") ?? 4), horizon_days: Number(fd.get("avail_horizon") ?? 14),
  });
}

function invitees(v: FormDataEntryValue | null): string[] {
  const list = [...new Set(String(v ?? "").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const bad = list.filter((e) => !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e));
  if (bad.length) throw new Error(`Not a valid email: ${bad.join(", ")}`);
  if (list.length > 10) throw new Error("At most 10 people can be invited to every meeting");
  return list;
}

async function uniqueSlug(name: string, exceptId?: string) {
  const base = slugify(name);
  let slug = base;
  for (let i = 2; i < 50; i++) {
    const q = db().from("businesses").select("id").eq("slug", slug);
    const r = await (exceptId ? q.neq("id", exceptId) : q).maybeSingle();
    if (!r.data) return slug;
    slug = `${base}-${i}`;
  }
  return `${base}-${Date.now()}`;
}

export async function createBusinessAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const data = parseForm(fd);
    // Connecting a sender identity to a business is an approval-gated action handled in Integrations.
    const { default_sender_integration_id: _s, calendar_integration_id: _c, ...rest } = data;
    void _s; void _c;
    const res = await db().from("businesses").insert({ ...rest, slug: await uniqueSlug(data.name) }).select("id").single();
    if (res.error) throw new Error(res.error.message);
    await logActivity({ businessId: res.data.id, actor: "owner", action: "business.created", entityType: "business", entityId: res.data.id });
    await selectBusinessAction(res.data.id);
    revalidatePath("/", "layout");
    redirect(`/businesses/${res.data.id}`);
  });
}

export async function updateBusinessAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const data = parseForm(fd);
    const current = await db().from("businesses").select("default_sender_integration_id").eq("id", id).single();
    if (current.error) throw new Error(current.error.message);
    // Only approved (active) sender identities can become a business's default sender.
    if (data.default_sender_integration_id && data.default_sender_integration_id !== current.data.default_sender_integration_id) {
      const integ = await db().from("integrations").select("status, provider").eq("id", data.default_sender_integration_id).single();
      if (integ.error || !isSenderProvider(integ.data.provider) || integ.data.status !== "active") {
        throw new Error("That sender identity is not approved yet. Approve it in Integrations first.");
      }
    }
    const res = await db().from("businesses").update({ ...data, slug: await uniqueSlug(data.name, id) }).eq("id", id);
    if (res.error) throw new Error(res.error.message);
    await logActivity({ businessId: id, actor: "owner", action: "business.updated", entityType: "business", entityId: id });
    revalidatePath(`/businesses/${id}`);
    revalidatePath("/", "layout");
  });
}

export async function setBusinessStatusAction(id: string, status: "active" | "archived"): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const res = await db().from("businesses").update({ status }).eq("id", id);
    if (res.error) throw new Error(res.error.message);
    if (status === "archived") {
      // Archiving pauses this business's active campaigns.
      await db().from("campaigns").update({ status: "paused", paused_at: new Date().toISOString(), status_reason: "business archived" }).eq("business_id", id).eq("status", "active");
    }
    await logActivity({ businessId: id, actor: "owner", action: `business.${status}`, entityType: "business", entityId: id });
    revalidatePath("/", "layout");
  });
}

export async function deleteBusinessAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const b = await db().from("businesses").select("name").eq("id", id).single();
    if (b.error) throw new Error(b.error.message);
    if (String(fd.get("confirm_name") ?? "").trim() !== b.data.name) {
      throw new Error("Type the business name exactly to confirm deletion.");
    }
    const res = await db().from("businesses").delete().eq("id", id);
    if (res.error) throw new Error(res.error.message);
    await logActivity({ actor: "owner", action: "business.deleted", details: { name: b.data.name } });
    await selectBusinessAction("all");
    revalidatePath("/", "layout");
    redirect("/businesses");
  });
}

/** Creates the three example profiles from the brief. Only names and descriptions; no invented facts. */
export async function createExampleBusinessesAction(): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const examples = [
      { name: "Tfix", description: "Website development, POS software, social media management and digital advertising.", services: ["Website development", "POS software", "Social media management", "Digital advertising"] },
      { name: "Countify", description: "Accounting, bookkeeping, VAT, payroll and tax services.", services: ["Accounting", "Bookkeeping", "VAT", "Payroll", "Tax services"] },
      { name: "Floofy Paws", description: "Pet grooming products; seeking retail and distribution partners.", services: ["Pet grooming products", "Wholesale / distribution partnerships"] },
    ];
    for (const ex of examples) {
      const exists = await db().from("businesses").select("id").ilike("name", ex.name).maybeSingle();
      if (exists.data) continue;
      const r = await db().from("businesses").insert({
        name: ex.name, slug: await uniqueSlug(ex.name), description: ex.description,
        services: ex.services.map((s) => ({ name: s, description: null })),
      }).select("id").single();
      if (r.data) await logActivity({ businessId: r.data.id, actor: "owner", action: "business.created", entityType: "business", entityId: r.data.id, details: { example: true } });
    }
    revalidatePath("/", "layout");
    redirect("/businesses");
  });
}

export async function analyzeBusinessAction(id: string, force: boolean): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const b = await db().from("businesses").select("website").eq("id", id).single();
    if (!b.data?.website) throw new Error("Add the business website first.");
    const bucket = force ? `force-${Date.now()}` : new Date().toISOString().slice(0, 10);
    await enqueue({ type: "business.analyze", businessId: id, payload: { force }, priority: 5, idempotencyKey: `analyze:${id}:${bucket}` });
    await logActivity({ businessId: id, actor: "owner", action: "business.analysis_requested", entityType: "business", entityId: id, details: { force } });
    revalidatePath(`/businesses/${id}`);
  });
}

export async function researchCompetitorsAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await enqueue({ type: "business.competitors", businessId: id, priority: 3, idempotencyKey: `competitors:${id}:${new Date().toISOString().slice(0, 13)}` });
    revalidatePath(`/businesses/${id}`);
  });
}

export async function saveReportEditAction(reportId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const raw = String(fd.get("content") ?? "");
    let content: unknown;
    try {
      content = JSON.parse(raw);
    } catch {
      throw new Error("Report must be valid JSON.");
    }
    const summary = str(fd.get("summary"));
    const r = await db().from("research_reports").update({ content, summary, manually_edited: true }).eq("id", reportId).select("business_id").single();
    if (r.error) throw new Error(r.error.message);
    revalidatePath(`/businesses/${r.data.business_id}`);
  });
}

export async function addKnowledgeAction(businessId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const title = str(fd.get("title"));
    const content = str(fd.get("content"));
    if (!title || !content) throw new Error("Title and content are required.");
    const r = await db().from("business_knowledge").insert({ business_id: businessId, kind: String(fd.get("kind") ?? "note"), title, content, source_url: str(fd.get("source_url")) });
    if (r.error) throw new Error(r.error.message);
    revalidatePath(`/businesses/${businessId}`);
  });
}

export async function deleteKnowledgeAction(businessId: string, id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await db().from("business_knowledge").delete().eq("id", id).eq("business_id", businessId);
    revalidatePath(`/businesses/${businessId}`);
  });
}
