import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { runStructured } from "@/lib/ai/claude";
import { EMAIL_WRITER_SYSTEM, PROSPECT_RESEARCH_SYSTEM } from "@/lib/ai/prompts";
import { EmailSequenceSchema, ProspectResearchSchema } from "@/lib/ai/schemas";
import { crawlPage, onlyKnownUrl, pagesAsPrompt, rankInternalLinks, type SourcePage } from "@/lib/discovery/crawl";
import { enqueue, setProgress, type Job } from "@/lib/jobs/queue";
import type { JobOutcome } from "@/lib/jobs/runner";
import { businessProfileText, latestIntel } from "@/lib/jobs/handlers/business";
import { computeAndSaveScore } from "@/lib/jobs/handlers/discovery";
import { getSettings } from "@/lib/settings";
import { logActivity } from "@/lib/activity";
import { sha256 } from "@/lib/crypto";

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------------------
// prospect.research
// ---------------------------------------------------------------------------

export async function researchProspect(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const leadId = String(job.payload.lead_id);
  const campaignLeadId = (job.payload.campaign_lead_id as string | undefined) ?? null;
  const lead = must(await db().from("leads").select("*").eq("id", leadId).eq("business_id", businessId).single(), "lead");
  const company = must(await db().from("companies").select("*").eq("id", lead.company_id).single(), "company");
  const settings = await getSettings();

  const since = new Date(Date.now() - settings.research_cache_days * 86400_000).toISOString();
  const cached = await db().from("prospect_research").select("id").eq("lead_id", leadId).gte("created_at", since).limit(1).maybeSingle();
  if (cached.data && !job.payload.force) {
    if (campaignLeadId) await enqueue({ type: "email.generate", businessId, campaignId: job.campaign_id, payload: { campaign_lead_id: campaignLeadId }, idempotencyKey: `gen:${campaignLeadId}:1`, parentJobId: job.id });
    return { kind: "done", result: { cached: true } };
  }

  const pages: SourcePage[] = [];
  if (company.website) {
    const home = await crawlPage(company.website).catch(() => null);
    if (home?.text) {
      pages.push({ url: home.finalUrl, title: home.title, text: home.text });
      for (const url of rankInternalLinks(home, 3)) {
        const p = await crawlPage(url).catch(() => null);
        if (p?.text) pages.push({ url: p.finalUrl, title: p.title, text: p.text });
      }
    }
  }
  const b = must(await db().from("businesses").select("*").eq("id", businessId).single(), "business");
  const intel = await latestIntel(businessId);
  const dm = lead.decision_maker_id ? (await db().from("decision_makers").select("full_name, title").eq("id", lead.decision_maker_id).single()).data : null;

  const facts = [
    `Company: ${company.name}`,
    company.industry ? `Industry/category: ${company.industry}` : null,
    company.city ? `Location: ${[company.city, company.country].filter(Boolean).join(", ")}` : null,
    company.registry_number ? `Registered company ${company.registry_number} (${company.registry_status}), incorporated ${company.incorporated_on ?? "unknown"}` : null,
    dm ? `Contact: ${dm.full_name}${dm.title ? `, ${dm.title}` : ""}` : null,
  ].filter(Boolean).join("\n");

  let output;
  let runId: string;
  if (!pages.length) {
    // Nothing to read: record an explicit "insufficient" result instead of letting the model guess.
    output = { summary: `No readable website for ${company.name}. Outreach should stay general.`, business_model: null, services_observed: [], opportunities: [], evidence: [], sufficient_information: false };
    runId = "";
  } else {
    await setProgress(job.id, { message: `Researching ${company.name}` });
    const r = await runStructured({
      agent: "prospect_research",
      businessId,
      jobId: job.id,
      system: PROSPECT_RESEARCH_SYSTEM,
      user: `${businessProfileText(b)}\n${intel ? `<seller_intel_summary>${intel.summary}</seller_intel_summary>\n` : ""}\n<prospect_facts>\n${facts}\n</prospect_facts>\n\nProspect website pages:\n${pagesAsPrompt(pages, 5000)}`,
      schema: ProspectResearchSchema,
      summary: `Research ${company.name}`,
    });
    output = r.output;
    runId = r.runId;
  }

  // Deterministic evidence check: URL must be one we read and the quote must appear on that page.
  const known = new Set(pages.map((p) => p.url));
  const textByUrl = new Map(pages.map((p) => [p.url, squash(p.text)]));
  const evidence = output.evidence.filter((e) => {
    const url = onlyKnownUrl(e.source_url, known);
    if (!url) return false;
    const q = squash(e.quote);
    return q.length >= 8 && (textByUrl.get(url) ?? "").includes(q.slice(0, 120));
  }).map((e) => ({ ...e, source_url: onlyKnownUrl(e.source_url, known)! }));
  const opportunities = output.opportunities.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) }));
  const sufficient = output.sufficient_information && evidence.length > 0;

  const ins = must(await db().from("prospect_research").insert({
    business_id: businessId, lead_id: leadId, company_id: company.id, summary: output.summary, business_model: output.business_model,
    services_observed: output.services_observed, opportunities, evidence, sufficient_information: sufficient,
    input_hash: sha256(pages.map((p) => p.url + p.text.length).join("|")), agent_run_id: runId || null,
  }).select("id").single(), "save research");

  await computeAndSaveScore(businessId, leadId);
  if (campaignLeadId) {
    await enqueue({ type: "email.generate", businessId, campaignId: job.campaign_id, payload: { campaign_lead_id: campaignLeadId }, idempotencyKey: `gen:${campaignLeadId}:1`, parentJobId: job.id });
  }
  return { kind: "done", result: { research_id: ins.id, evidence: evidence.length, dropped_evidence: output.evidence.length - evidence.length, sufficient } };
}

// ---------------------------------------------------------------------------
// campaign.prepare — select leads, start research + drafting
// ---------------------------------------------------------------------------

export async function prepareCampaign(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const campaignId = job.campaign_id ?? String(job.payload.campaign_id);
  const c = must(await db().from("campaigns").select("*, campaign_settings(*)").eq("id", campaignId).eq("business_id", businessId).single(), "campaign");
  const s = (Array.isArray(c.campaign_settings) ? c.campaign_settings[0] : c.campaign_settings) ?? {};
  await db().from("campaigns").update({ status: "researching", status_reason: null }).eq("id", campaignId);

  // Leads already active in another campaign of this business are excluded to avoid double-contacting.
  const busy = await db().from("campaign_leads").select("lead_id").eq("business_id", businessId).in("status", ["approved", "active", "drafted", "researching"]).neq("campaign_id", campaignId);
  const busyIds = new Set((busy.data ?? []).map((r) => r.lead_id));
  const already = await db().from("campaign_leads").select("lead_id").eq("campaign_id", campaignId);
  const alreadyIds = new Set((already.data ?? []).map((r) => r.lead_id));

  let q = db().from("leads")
    .select("id, company_id, score, primary_contact_id, decision_maker_id, contacts:contacts!leads_business_id_primary_contact_id_fkey(id, value, contact_type, is_generic, verification_status), companies(country, city, industry)")
    .eq("business_id", businessId).in("status", ["new", "qualified"]).not("primary_contact_id", "is", null)
    .gte("score", s.min_lead_score ?? 0)
    .order("score", { ascending: false, nullsFirst: false }).limit(2000);
  if (c.icp_segment_id) q = q.eq("icp_segment_id", c.icp_segment_id);
  const leads = must(await q, "candidate leads") as unknown as {
    id: string; company_id: string; contacts: { id: string; value: string; contact_type: string; is_generic: boolean; verification_status: string } | null;
  }[];

  const perCompany = new Map<string, number>();
  const picked: { leadId: string; contactId: string }[] = [];
  for (const l of leads) {
    if (picked.length >= c.target_prospect_count) break;
    if (busyIds.has(l.id) || alreadyIds.has(l.id)) continue;
    const ct = l.contacts;
    if (!ct || ct.contact_type !== "email") continue;
    if (["invalid", "syntax_invalid", "no_mx"].includes(ct.verification_status)) continue;
    if (s.require_verified_email && ct.verification_status !== "valid") continue;
    if (s.allow_unverified_emails === false && ct.verification_status === "unverified") continue;
    if (s.allow_generic_emails === false && ct.is_generic) continue;
    const n = perCompany.get(l.company_id) ?? 0;
    if (n >= (s.max_contacts_per_company ?? 1)) continue;
    const sup = await db().rpc("is_suppressed", { p_business_id: businessId, p_email: ct.value });
    if (sup.data === true) continue;
    perCompany.set(l.company_id, n + 1);
    picked.push({ leadId: l.id, contactId: ct.id });
  }

  if (!picked.length && !alreadyIds.size) {
    await db().from("campaigns").update({ status: "draft", status_reason: "No eligible leads with an email address. Run company discovery first, or relax the lead filters." }).eq("id", campaignId);
    return { kind: "done", result: { picked: 0 } };
  }
  for (const p of picked) {
    const r = await db().from("campaign_leads").insert({ business_id: businessId, campaign_id: campaignId, lead_id: p.leadId, contact_id: p.contactId, status: "researching" }).select("id").single();
    if (r.error) continue;
    await db().from("leads").update({ status: "in_campaign" }).eq("id", p.leadId);
    await enqueue({ type: "prospect.research", businessId, campaignId, payload: { lead_id: p.leadId, campaign_lead_id: r.data.id }, idempotencyKey: `research:${r.data.id}`, parentJobId: job.id });
  }
  await logActivity({ businessId, actor: "system", action: "campaign.prepared", entityType: "campaign", entityId: campaignId, details: { leads: picked.length } });
  return { kind: "done", result: { picked: picked.length } };
}

// ---------------------------------------------------------------------------
// email.generate — personalised sequence drafts for one campaign lead
// ---------------------------------------------------------------------------

export async function generateEmails(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const clId = String(job.payload.campaign_lead_id);
  const onlyStep = job.payload.step_number ? Number(job.payload.step_number) : null;
  const tone = (job.payload.tone as string | undefined) ?? null;
  const cl = must(await db().from("campaign_leads").select("*").eq("id", clId).eq("business_id", businessId).single(), "campaign lead");
  if (["stopped", "completed"].includes(cl.status)) return { kind: "done", result: { skipped: cl.status } };
  const campaign = must(await db().from("campaigns").select("*").eq("id", cl.campaign_id).single(), "campaign");
  const seq = must(await db().from("email_sequences").select("id, email_sequence_steps(*)").eq("campaign_id", campaign.id).single(), "sequence");
  const steps = ((seq.email_sequence_steps ?? []) as { step_number: number; delay_days: number; instructions: string | null; template_id: string | null }[])
    .sort((a, z) => a.step_number - z.step_number)
    .filter((st) => !onlyStep || st.step_number === onlyStep);
  const lead = must(await db().from("leads").select("*").eq("id", cl.lead_id).single(), "lead");
  const [company, dm, contact, research, b, knowledge, templates, intel] = await Promise.all([
    db().from("companies").select("*").eq("id", lead.company_id).single(),
    lead.decision_maker_id ? db().from("decision_makers").select("*").eq("id", lead.decision_maker_id).single() : Promise.resolve({ data: null }),
    db().from("contacts").select("*").eq("id", cl.contact_id).single(),
    db().from("prospect_research").select("*").eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db().from("businesses").select("*").eq("id", businessId).single(),
    db().from("business_knowledge").select("kind, title, content").eq("business_id", businessId).limit(25),
    db().from("email_templates").select("id, name, subject, body, instructions").eq("business_id", businessId),
    latestIntel(businessId),
  ]);
  const segment = campaign.icp_segment_id ? (await db().from("icp_segments").select("name, business_needs, decision_maker_titles").eq("id", campaign.icp_segment_id).single()).data : null;
  const r = research.data;
  const firstName = (dm.data as { first_name?: string } | null)?.first_name ?? null;
  const templateFor = (id: string | null) => (templates.data ?? []).find((t) => t.id === id);

  const user = [
    businessProfileText(b.data!),
    `Booking link: ${b.data!.booking_link ?? "none"}`,
    intel ? `<seller_intel_summary>${intel.summary}</seller_intel_summary>` : "",
    `<knowledge_base>\n${(knowledge.data ?? []).map((k) => `- [${k.kind}] ${k.title}: ${k.content}`).join("\n")}\n</knowledge_base>`,
    `<campaign>\nObjective: ${campaign.objective}\nTone: ${tone ?? campaign.tone}\n${segment ? `ICP segment: ${segment.name}; needs: ${(segment.business_needs ?? []).join("; ")}` : ""}\n</campaign>`,
    `<recipient>\nCompany: ${company.data!.name}\nFirst name: ${firstName ?? "unknown (use a neutral greeting)"}\nRole: ${(dm.data as { title?: string } | null)?.title ?? "unknown"}\nEmail type: ${contact.data!.is_generic ? "generic company inbox" : "personal"}\n</recipient>`,
    `<prospect_research sufficient="${r?.sufficient_information ? "true" : "false"}">\nSummary: ${r?.summary ?? "none"}\nOpportunities: ${JSON.stringify(r?.opportunities ?? [])}\nEvidence: ${JSON.stringify(r?.evidence ?? [])}\n</prospect_research>`,
    `<sequence>\n${steps.map((st) => {
      const t = templateFor(st.template_id);
      return `Step ${st.step_number} (send ${st.step_number === 1 ? "first" : `${st.delay_days} days after the previous email`}): ${st.instructions ?? (st.step_number === 1 ? "Initial email" : "Short follow-up")}${t ? `\nTemplate to adapt — subject: ${t.subject}\nbody: ${t.body}${t.instructions ? `\nnotes: ${t.instructions}` : ""}` : ""}`;
    }).join("\n\n")}\n</sequence>`,
    `Write exactly one email per step listed.`,
  ].join("\n\n");

  const { output, runId } = await runStructured({
    agent: "email_writer",
    businessId,
    jobId: job.id,
    system: EMAIL_WRITER_SYSTEM,
    user,
    schema: EmailSequenceSchema,
    reuseCached: !job.payload.regenerate,
    summary: `Emails for ${company.data!.name}`,
  });

  const evidenceUrls = new Set(((r?.evidence as { source_url: string }[]) ?? []).map((e) => e.source_url));
  let created = 0;
  for (const st of steps) {
    const e = output.emails.find((x) => x.step_number === st.step_number);
    if (!e) continue;
    const evidence = e.evidence.filter((x) => evidenceUrls.has(x.source_url));
    // Replace an existing draft for this step (approved/sent ones are never overwritten).
    const existing = await db().from("email_messages").select("id, status").eq("campaign_lead_id", clId).eq("kind", "sequence").eq("step_number", st.step_number).neq("status", "cancelled").maybeSingle();
    if (existing.data && existing.data.status !== "draft") continue;
    if (existing.data) await db().from("email_messages").update({ status: "cancelled", error: "regenerated" }).eq("id", existing.data.id);
    const ins = await db().from("email_messages").insert({
      business_id: businessId, campaign_id: campaign.id, campaign_lead_id: clId, direction: "outbound", kind: "sequence",
      step_number: st.step_number, subject: e.subject.trim(), body_text: e.body.trim(), to_email: contact.data!.value,
      status: "draft", personalization_rationale: e.personalization_rationale + (evidence.length < e.evidence.length ? ` [${e.evidence.length - evidence.length} unsupported evidence item(s) removed]` : ""),
      personalization_evidence: evidence, cta: e.cta, tone: tone ?? campaign.tone, ai_generated: true, agent_run_id: runId,
    });
    if (!ins.error) created++;
  }
  await db().from("campaign_leads").update({ status: "drafted" }).eq("id", clId).in("status", ["pending", "researching", "drafted"]);

  // When every lead has drafts, the campaign waits for the owner's approval.
  const pendingLeads = await db().from("campaign_leads").select("id", { count: "exact", head: true }).eq("campaign_id", campaign.id).in("status", ["pending", "researching"]);
  if ((pendingLeads.count ?? 0) === 0 && campaign.status === "researching") {
    await db().from("campaigns").update({ status: "awaiting_approval" }).eq("id", campaign.id);
    await logActivity({ businessId, actor: "system", action: "campaign.awaiting_approval", entityType: "campaign", entityId: campaign.id });
  }
  return { kind: "done", result: { created } };
}
