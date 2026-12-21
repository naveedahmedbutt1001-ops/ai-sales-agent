import "server-only";
import { z } from "zod";
import { db, must } from "@/lib/supabase/admin";
import { enqueue, cancelJobs } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { totals } from "@/lib/analytics";
import { REPLY_CATEGORIES } from "@/lib/ai/schemas";

export type ToolLink = { label: string; href?: string; detail?: string };
export type ToolCtx = { selectedBusinessId: string | null; links: ToolLink[] };

async function resolveBusiness(ctx: ToolCtx, ref: string | null | undefined) {
  if (!ref) {
    if (!ctx.selectedBusinessId) throw new Error("No business named and none selected. Ask which business.");
    return must(await db().from("businesses").select("id, name").eq("id", ctx.selectedBusinessId).single(), "business");
  }
  if (/^[0-9a-f-]{36}$/i.test(ref)) return must(await db().from("businesses").select("id, name").eq("id", ref).single(), "business");
  const safe = ref.replace(/[%_,()]/g, "");
  const r = must(await db().from("businesses").select("id, name").eq("status", "active").or(`name.ilike.%${safe}%,slug.ilike.%${safe}%`), "find business");
  if (r.length === 1) return r[0];
  if (!r.length) throw new Error(`No active business matches “${ref}”.`);
  throw new Error(`Several businesses match “${ref}”: ${r.map((b) => b.name).join(", ")}. Ask which one.`);
}

async function resolveCampaign(ctx: ToolCtx, ref: string, businessRef?: string | null) {
  let q = db().from("campaigns").select("id, name, status, business_id");
  if (/^[0-9a-f-]{36}$/i.test(ref)) q = q.eq("id", ref);
  else q = q.ilike("name", `%${ref.replace(/[%_]/g, "")}%`);
  if (businessRef || ctx.selectedBusinessId) q = q.eq("business_id", (await resolveBusiness(ctx, businessRef)).id);
  const r = must(await q.limit(5), "find campaign");
  if (r.length === 1) return r[0];
  if (!r.length) throw new Error(`No campaign matches “${ref}”.`);
  throw new Error(`Several campaigns match: ${r.map((c) => c.name).join(", ")}. Ask which one.`);
}

type ToolDef<S extends z.ZodType> = { name: string; description: string; schema: S; run: (input: z.infer<S>, ctx: ToolCtx) => Promise<unknown> };
const tool = <S extends z.ZodType>(t: ToolDef<S>) => t;

const businessArg = z.string().nullable().optional().describe("Business name or id. Omit to use the business selected in the app.");

export const TOOLS = [
  tool({
    name: "list_businesses",
    description: "List the owner's active businesses with ids.",
    schema: z.object({}),
    run: async () => must(await db().from("businesses").select("id, name, website, status").eq("status", "active").order("name"), "businesses"),
  }),
  tool({
    name: "find_companies",
    description: "Start a background company discovery search from a plain-English request (e.g. '50 independent restaurants in London'). Uses free public sources (Companies House, OpenStreetMap, configured search providers). Results appear in Company Discovery and Lead Database as the job runs.",
    schema: z.object({ business: businessArg, request: z.string().min(3), limit: z.number().int().min(1).max(500).nullable().optional() }),
    run: async (i, ctx) => {
      const b = await resolveBusiness(ctx, i.business);
      const jobId = await enqueue({ type: "discovery.run", businessId: b.id, payload: { request: i.request, ...(i.limit ? { limit: i.limit } : {}) }, priority: 4 });
      await logActivity({ businessId: b.id, actor: "ai", action: "discovery.requested", details: { request: i.request, via: "command" } });
      ctx.links.push({ label: "Follow the discovery job", href: "/discovery" });
      return { queued: true, job_id: jobId, business: b.name };
    },
  }),
  tool({
    name: "research_business",
    description: "Queue a website analysis of one of the owner's businesses (services, positioning, knowledge base).",
    schema: z.object({ business: businessArg }),
    run: async (i, ctx) => {
      const b = await resolveBusiness(ctx, i.business);
      await enqueue({ type: "business.analyze", businessId: b.id, payload: { force: true }, priority: 5, idempotencyKey: `analyze:${b.id}:${new Date().toISOString().slice(0, 13)}` });
      ctx.links.push({ label: `${b.name} profile`, href: `/businesses/${b.id}?tab=intel` });
      return { queued: true, business: b.name };
    },
  }),
  tool({
    name: "research_competitors",
    description: "Queue competitor research for a business.",
    schema: z.object({ business: businessArg }),
    run: async (i, ctx) => {
      const b = await resolveBusiness(ctx, i.business);
      await enqueue({ type: "business.competitors", businessId: b.id, priority: 3, idempotencyKey: `competitors:${b.id}:${new Date().toISOString().slice(0, 13)}` });
      ctx.links.push({ label: "Market Research", href: "/research" });
      return { queued: true, business: b.name };
    },
  }),
  tool({
    name: "generate_icp",
    description: "Queue generation of ideal customer profile segments for a business (owner approves them in ICP Builder).",
    schema: z.object({ business: businessArg, guidance: z.string().nullable().optional() }),
    run: async (i, ctx) => {
      const b = await resolveBusiness(ctx, i.business);
      await enqueue({ type: "icp.generate", businessId: b.id, payload: { request: i.guidance ?? null }, priority: 5 });
      ctx.links.push({ label: "ICP Builder", href: "/icp" });
      return { queued: true, business: b.name };
    },
  }),
  tool({
    name: "search_leads",
    description: "Search the lead database. Returns up to 25 leads with score, company, person and email status.",
    schema: z.object({ business: businessArg, min_score: z.number().int().min(0).max(100).nullable().optional(), status: z.string().nullable().optional(), company_name: z.string().nullable().optional() }),
    run: async (i, ctx) => {
      let q = db().from("leads").select("id, score, status, companies!inner(name, city, industry), decision_makers(full_name, title), contacts:contacts!leads_business_id_primary_contact_id_fkey(value, verification_status)").order("score", { ascending: false, nullsFirst: false }).limit(25);
      if (i.business || ctx.selectedBusinessId) q = q.eq("business_id", (await resolveBusiness(ctx, i.business)).id);
      if (i.min_score) q = q.gte("score", i.min_score);
      if (i.status) q = q.eq("status", i.status);
      if (i.company_name) q = q.ilike("companies.name", `%${i.company_name.replace(/[%_]/g, "")}%`);
      ctx.links.push({ label: "Lead Database", href: "/leads" });
      return must(await q, "leads");
    },
  }),
  tool({
    name: "research_lead",
    description: "Queue prospect research (public website evidence) for one lead by id.",
    schema: z.object({ lead_id: z.string().uuid() }),
    run: async (i, ctx) => {
      const l = must(await db().from("leads").select("business_id").eq("id", i.lead_id).single(), "lead");
      await enqueue({ type: "prospect.research", businessId: l.business_id, payload: { lead_id: i.lead_id, force: true }, priority: 6 });
      ctx.links.push({ label: "Lead", href: `/leads/${i.lead_id}` });
      return { queued: true };
    },
  }),
  tool({
    name: "list_campaigns",
    description: "List campaigns with status and real send/reply counts.",
    schema: z.object({ business: businessArg, status: z.string().nullable().optional() }),
    run: async (i, ctx) => {
      let q = db().from("campaign_stats").select("campaign_id, name, status, leads, sent, replied, positive, bounced, meetings").limit(50);
      if (i.business || ctx.selectedBusinessId) q = q.eq("business_id", (await resolveBusiness(ctx, i.business)).id);
      if (i.status) q = q.eq("status", i.status);
      ctx.links.push({ label: "Campaigns", href: "/campaigns" });
      return must(await q, "campaigns");
    },
  }),
  tool({
    name: "prepare_campaign",
    description: "For an existing draft campaign: select matching leads, research them and draft emails in the background. Nothing is sent; the owner reviews and approves drafts in the app.",
    schema: z.object({ campaign: z.string(), business: businessArg }),
    run: async (i, ctx) => {
      const c = await resolveCampaign(ctx, i.campaign, i.business);
      if (["active", "completed"].includes(c.status)) throw new Error(`Campaign is ${c.status}`);
      await enqueue({ type: "campaign.prepare", businessId: c.business_id, campaignId: c.id, payload: { campaign_id: c.id }, idempotencyKey: `prepare:${c.id}:${Date.now()}`, priority: 5 });
      await db().from("campaigns").update({ status: "researching", status_reason: null }).eq("id", c.id);
      ctx.links.push({ label: `Review ${c.name}`, href: `/campaigns/${c.id}` });
      return { queued: true, campaign: c.name };
    },
  }),
  tool({
    name: "pause_campaign",
    description: "Pause an active campaign (stops further sends). Resuming must be done by the owner in the app.",
    schema: z.object({ campaign: z.string(), business: businessArg, emergency: z.boolean().nullable().optional() }),
    run: async (i, ctx) => {
      const c = await resolveCampaign(ctx, i.campaign, i.business);
      const now = new Date().toISOString();
      if (i.emergency) {
        await db().from("campaigns").update({ status: "paused", paused_at: now, emergency_stopped_at: now, status_reason: "Emergency stop (command)" }).eq("id", c.id);
        await cancelJobs({ campaignId: c.id });
      } else {
        if (c.status !== "active") throw new Error(`Campaign “${c.name}” is ${c.status}, not active`);
        await db().from("campaigns").update({ status: "paused", paused_at: now, status_reason: "Paused via command" }).eq("id", c.id);
        await cancelJobs({ campaignId: c.id, types: ["email.send"] });
      }
      await logActivity({ businessId: c.business_id, actor: "owner", action: i.emergency ? "campaign.emergency_stop" : "campaign.paused", entityType: "campaign", entityId: c.id, details: { via: "command" } });
      ctx.links.push({ label: c.name, href: `/campaigns/${c.id}` });
      return { paused: true, campaign: c.name };
    },
  }),
  tool({
    name: "list_replies",
    description: "List recent inbox replies with their classification. Optional filters: category, only those needing action.",
    schema: z.object({ business: businessArg, category: z.enum(REPLY_CATEGORIES).nullable().optional(), needs_action: z.boolean().nullable().optional() }),
    run: async (i, ctx) => {
      let q = db().from("inbox_replies").select("id, from_email, subject, snippet, received_at, status, reply_classifications(category, confidence, created_at)").order("received_at", { ascending: false }).limit(25);
      if (i.business || ctx.selectedBusinessId) q = q.eq("business_id", (await resolveBusiness(ctx, i.business)).id);
      if (i.needs_action) q = q.in("status", ["new", "awaiting_approval"]);
      const rows = must(await q, "replies").map((r) => {
        const cls = ((r.reply_classifications ?? []) as { category: string; confidence: number; created_at: string }[]).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
        return { id: r.id, from: r.from_email, subject: r.subject, snippet: r.snippet?.slice(0, 200), received_at: r.received_at, status: r.status, category: cls?.category ?? null };
      });
      ctx.links.push({ label: "AI Inbox", href: "/inbox" });
      return i.category ? rows.filter((r) => r.category === i.category) : rows;
    },
  }),
  tool({
    name: "get_stats",
    description: "Real counts (companies, leads, emails sent, replies, positive replies, bounces, unsubscribes, meetings, AI cost) for a period.",
    schema: z.object({ business: businessArg, days: z.number().int().min(1).max(3650).nullable().optional() }),
    run: async (i, ctx) => {
      const b = i.business || ctx.selectedBusinessId ? await resolveBusiness(ctx, i.business) : null;
      ctx.links.push({ label: "Analytics", href: "/analytics" });
      return { business: b?.name ?? "all businesses", days: i.days ?? "all time", ...(await totals(b?.id ?? null, i.days ? new Date(Date.now() - i.days * 86400_000) : null)) };
    },
  }),
];

export function toolDefinitions() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.schema, { target: "draft-7" }) as { type: "object"; [k: string]: unknown } }));
}
