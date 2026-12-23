"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { enqueue, cancelJobs } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { getSettings } from "@/lib/settings";
import { fnum, fstr, flines, fuuid } from "@/lib/form";
import { BlockedError } from "@/lib/errors";
import { isSenderProvider } from "@/lib/senders";

const TONES = ["professional", "friendly", "direct", "consultative", "casual"];

function campaignFields(fd: FormData) {
  const tone = fstr(fd, "tone") ?? "professional";
  const days = fd.getAll("send_days").map(Number).filter((d) => d >= 1 && d <= 7);
  return {
    name: fstr(fd, "name") ?? "Untitled campaign",
    objective: fstr(fd, "objective") ?? "",
    icp_segment_id: fstr(fd, "icp_segment_id"),
    target_geography: fstr(fd, "target_geography"),
    industry: fstr(fd, "industry"),
    company_size: fstr(fd, "company_size"),
    target_prospect_count: Math.max(1, Math.min(5000, fnum(fd, "target_prospect_count", 50))),
    decision_maker_titles: flines(fd, "decision_maker_titles"),
    sender_integration_id: fstr(fd, "sender_integration_id"),
    sender_pool: [...new Set(fd.getAll("sender_pool").map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x) && x !== fstr(fd, "sender_integration_id")))],
    daily_send_limit: Math.max(1, Math.min(500, fnum(fd, "daily_send_limit", 20))),
    timezone: fstr(fd, "timezone") ?? "Europe/London",
    send_days: days.length ? days : [1, 2, 3, 4, 5],
    send_window_start: fstr(fd, "send_window_start") ?? "09:00",
    send_window_end: fstr(fd, "send_window_end") ?? "17:00",
    tone: TONES.includes(tone) ? tone : "professional",
    start_date: fstr(fd, "start_date"),
    end_date: fstr(fd, "end_date"),
  };
}

function settingsFields(fd: FormData) {
  return {
    auto_send_followups: fd.get("auto_send_followups") === "on",
    min_lead_score: Math.max(0, Math.min(100, fnum(fd, "min_lead_score", 0))),
    require_verified_email: fd.get("require_verified_email") === "on",
    allow_generic_emails: fd.get("allow_generic_emails") === "on",
    allow_unverified_emails: fd.get("allow_unverified_emails") === "on",
    max_contacts_per_company: Math.max(1, Math.min(5, fnum(fd, "max_contacts_per_company", 1))),
  };
}

async function assertSender(businessId: string, integrationId: string | null, dailyLimit: number, pool: string[] = []) {
  if (!integrationId) {
    if (pool.length) throw new Error("Choose a main sender before adding extra mailboxes");
    return;
  }
  const ids = [integrationId, ...pool];
  const rows = must(await db().from("integrations").select("id, provider, status, daily_send_cap, business_id, account_email").in("id", ids), "senders");
  if (rows.length !== ids.length) throw new Error("A chosen sender no longer exists");
  let total = 0;
  for (const s of rows) {
    if (!isSenderProvider(s.provider)) throw new Error("Senders must be connected mailboxes or Gmail accounts");
    if (s.business_id && s.business_id !== businessId) throw new Error(`${s.account_email} belongs to another business`);
    total += s.daily_send_cap ?? 30;
  }
  if (dailyLimit > total) throw new Error(`Daily limit ${dailyLimit} exceeds the combined cap of the chosen mailboxes (${total}/day). Add mailboxes or raise caps on the Integrations page first.`);
}

export async function createCampaignAction(fd: FormData): Promise<ActionResult> {
  let id = "";
  const r = await act(async () => {
    await requireOwner();
    const businessId = fuuid(fd, "business_id");
    const f = campaignFields(fd);
    if (!f.objective) throw new Error("Objective is required");
    await assertSender(businessId, f.sender_integration_id, f.daily_send_limit, f.sender_pool);
    const c = must(await db().from("campaigns").insert({ business_id: businessId, ...f }).select("id").single(), "create campaign");
    id = c.id;
    must(await db().from("campaign_settings").insert({ campaign_id: c.id, business_id: businessId, ...settingsFields(fd) }).select("campaign_id").single(), "settings");
    const seq = must(await db().from("email_sequences").insert({ business_id: businessId, campaign_id: c.id }).select("id").single(), "sequence");
    const delays = String(fd.get("followup_delays") ?? "3,7").split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 1 && n <= 60).slice(0, 9);
    const steps = [{ step_number: 1, delay_days: 0, instructions: fstr(fd, "step1_instructions") ?? "Initial email" }, ...delays.map((d, i) => ({ step_number: i + 2, delay_days: d, instructions: i === delays.length - 1 && delays.length > 1 ? "Final short follow-up; offer to close the loop politely" : "Short follow-up adding one new, relevant point" }))];
    must(await db().from("email_sequence_steps").insert(steps.map((s) => ({ ...s, business_id: businessId, sequence_id: seq.id }))).select("id"), "steps");
    await logActivity({ businessId, actor: "owner", action: "campaign.created", entityType: "campaign", entityId: c.id, details: { name: f.name } });
  });
  if (!r.ok) return r;
  redirect(`/campaigns/${id}`);
}

export async function updateCampaignAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").select("*").eq("id", id).single(), "campaign");
    const f = campaignFields(fd);
    if (!f.objective) throw new Error("Objective is required");
    await assertSender(c.business_id, f.sender_integration_id, f.daily_send_limit, f.sender_pool);
    const patch: Record<string, unknown> = { ...f };
    const notes: string[] = [];
    // Changing the objective of an approved campaign revokes approval and pauses sending.
    if (c.approved_at && f.objective !== c.approved_objective) {
      patch.approved_at = null;
      if (c.status === "active") { patch.status = "paused"; patch.paused_at = new Date().toISOString(); }
      else if (c.status === "ready") patch.status = "awaiting_approval";
      patch.status_reason = "Objective changed: re-approval required";
      notes.push("objective changed, so the campaign needs approval again");
    }
    const samePool = [...((c.sender_pool as string[]) ?? [])].sort().join() === [...f.sender_pool].sort().join();
    if ((c.sender_integration_id !== f.sender_integration_id || !samePool) && c.approved_at) {
      patch.approved_at = null;
      if (c.status === "active") { patch.status = "paused"; patch.paused_at = new Date().toISOString(); }
      patch.status_reason = "Sender identity changed: re-approval required";
      notes.push("sender changed, so the campaign needs approval again");
    }
    if (c.approved_daily_send_limit != null && f.daily_send_limit > c.approved_daily_send_limit) {
      notes.push(`the higher daily limit (${f.daily_send_limit}) takes effect only after you approve it; ${c.approved_daily_send_limit}/day stays in force`);
    }
    must(await db().from("campaigns").update(patch).eq("id", id).select("id").single(), "update campaign");
    await db().from("campaign_settings").update(settingsFields(fd)).eq("campaign_id", id);
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.updated", entityType: "campaign", entityId: id, details: { notes } });
    revalidatePath(`/campaigns/${id}`);
    return notes.length ? `Saved — ${notes.join("; ")}.` : "Saved";
  });
}

export async function updateStepAction(stepId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("email_sequence_steps").update({ delay_days: Math.max(0, Math.min(60, fnum(fd, "delay_days", 3))), instructions: fstr(fd, "instructions"), template_id: fstr(fd, "template_id") }).eq("id", stepId).select("id").single(), "step");
    return "Step saved";
  });
}

export async function prepareCampaignAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").select("business_id, status").eq("id", id).single(), "campaign");
    if (["active", "completed"].includes(c.status)) throw new Error(`Campaign is ${c.status}`);
    await enqueue({ type: "campaign.prepare", businessId: c.business_id, campaignId: id, payload: { campaign_id: id }, idempotencyKey: `prepare:${id}:${Date.now()}`, priority: 5 });
    await db().from("campaigns").update({ status: "researching", status_reason: null }).eq("id", id);
    revalidatePath(`/campaigns/${id}`);
    return "Selecting leads, researching and drafting emails in the background";
  });
}

export async function approveEmailAction(messageId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const m = must(await db().from("email_messages").update({ status: "approved", approved_at: new Date().toISOString() }).eq("id", messageId).eq("status", "draft").select("business_id, campaign_id, kind").single(), "approve email");
    await logActivity({ businessId: m.business_id, actor: "owner", action: "email.approved", entityType: "email_message", entityId: messageId });
    return "Email approved";
  });
}

export async function unapproveEmailAction(messageId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("email_messages").update({ status: "draft", approved_at: null }).eq("id", messageId).eq("status", "approved").select("id").single(), "unapprove");
    return "Moved back to draft";
  });
}

export async function editEmailAction(messageId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const subject = fstr(fd, "subject");
    const body = fstr(fd, "body");
    if (!subject || !body) throw new Error("Subject and body are required");
    // Editing an approved email returns it to draft so the final text is what gets approved.
    must(await db().from("email_messages").update({ subject, body_text: body, status: "draft", approved_at: null, ai_generated: false }).eq("id", messageId).in("status", ["draft", "approved"]).select("id").single(), "edit email");
    return "Saved as draft. Approve it when ready.";
  });
}

export async function regenerateEmailAction(campaignLeadId: string, stepNumber: number, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const cl = must(await db().from("campaign_leads").select("business_id, campaign_id").eq("id", campaignLeadId).single(), "campaign lead");
    const tone = fstr(fd, "tone");
    await enqueue({ type: "email.generate", businessId: cl.business_id, campaignId: cl.campaign_id, payload: { campaign_lead_id: campaignLeadId, step_number: stepNumber, regenerate: true, tone: tone && TONES.includes(tone) ? tone : undefined }, idempotencyKey: `regen:${campaignLeadId}:${stepNumber}:${Date.now()}`, priority: 7 });
    return "Regenerating in the background";
  });
}

export async function approveAllDraftsAction(campaignId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const s = (await db().from("campaign_settings").select("auto_send_followups").eq("campaign_id", campaignId).maybeSingle()).data;
    let q = db().from("email_messages").update({ status: "approved", approved_at: new Date().toISOString() }).eq("campaign_id", campaignId).eq("kind", "sequence").eq("status", "draft");
    if (!s?.auto_send_followups) q = q.eq("step_number", 1);
    const r = must(await q.select("id"), "approve all");
    const c = must(await db().from("campaigns").select("business_id").eq("id", campaignId).single(), "campaign");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "email.approved_bulk", entityType: "campaign", entityId: campaignId, details: { count: r.length, followups: Boolean(s?.auto_send_followups) } });
    return `${r.length} email(s) approved${s?.auto_send_followups ? "" : " (first emails only; follow-ups need individual approval because automatic follow-ups are off)"}`;
  });
}

export async function excludeLeadAction(campaignLeadId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const cl = must(await db().from("campaign_leads").update({ status: "excluded", next_send_at: null, stop_reason: "excluded by owner" }).eq("id", campaignLeadId).select("lead_id, campaign_id").single(), "exclude");
    await db().from("email_messages").update({ status: "cancelled", error: "lead excluded" }).eq("campaign_lead_id", campaignLeadId).in("status", ["draft", "approved"]);
    await db().from("leads").update({ status: "qualified" }).eq("id", cl.lead_id).eq("status", "in_campaign");
    return "Lead excluded";
  });
}

/** Owner approves the campaign: objective, sender, and daily limit as they stand now. */
export async function approveCampaignAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").select("*").eq("id", id).single(), "campaign");
    if (!c.sender_integration_id) throw new Error("Choose a sender identity first");
    const senders = must(await db().from("integrations").select("account_email, status").in("id", [c.sender_integration_id, ...((c.sender_pool as string[]) ?? [])]), "senders");
    const notReady = senders.filter((x) => x.status !== "active").map((x) => x.account_email);
    if (notReady.length) throw new Error(`Not approved yet: ${notReady.join(", ")}. Approve them on the Integrations page.`);
    const drafts = await db().from("email_messages").select("id", { count: "exact", head: true }).eq("campaign_id", id).eq("kind", "sequence").in("status", ["draft", "approved"]);
    if (!drafts.count) throw new Error("No emails drafted yet. Prepare the campaign first.");
    const now = new Date().toISOString();
    must(await db().from("campaigns").update({
      approved_at: now, approved_objective: c.objective, approved_daily_send_limit: c.daily_send_limit,
      status: c.status === "paused" ? "paused" : "ready", status_reason: null,
    }).eq("id", id).select("id").single(), "approve");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.approved", entityType: "campaign", entityId: id, details: { objective: c.objective, daily_limit: c.daily_send_limit } });
    revalidatePath(`/campaigns/${id}`);
    return "Campaign approved";
  });
}

export async function approveLimitAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").select("business_id, daily_send_limit, approved_daily_send_limit").eq("id", id).single(), "campaign");
    must(await db().from("campaigns").update({ approved_daily_send_limit: c.daily_send_limit }).eq("id", id).select("id").single(), "approve limit");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.limit_approved", entityType: "campaign", entityId: id, details: { from: c.approved_daily_send_limit, to: c.daily_send_limit } });
    return `Daily limit ${c.daily_send_limit} approved`;
  });
}

/** Launch = owner approves sending the initial batch. Only leads with an approved first email start. */
export async function launchCampaignAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    if ((await getSettings()).global_emergency_stop) throw new BlockedError("Global emergency stop is on (Settings).", "emergency_stop");
    const c = must(await db().from("campaigns").select("*").eq("id", id).single(), "campaign");
    if (!c.approved_at || c.approved_objective !== c.objective) throw new Error("Approve the campaign first");
    if (!["ready", "awaiting_approval"].includes(c.status)) throw new Error(`Campaign is ${c.status}`);
    const sender = must(await db().from("integrations").select("status").eq("id", c.sender_integration_id).single(), "sender");
    if (sender.status !== "active") throw new Error("Sender identity is not active");
    const firsts = must(await db().from("email_messages").select("campaign_lead_id").eq("campaign_id", id).eq("kind", "sequence").eq("step_number", 1).eq("status", "approved"), "approved emails");
    if (!firsts.length) throw new Error("Approve at least one first email before launching");
    const startAt = c.start_date && new Date(`${c.start_date}T00:00:00Z`) > new Date() ? new Date(`${c.start_date}T00:00:00Z`) : new Date();
    const ids = firsts.map((m) => m.campaign_lead_id!).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      await db().from("campaign_leads").update({ status: "active", current_step: 0, next_send_at: startAt.toISOString() }).in("id", ids.slice(i, i + 200)).in("status", ["drafted", "approved"]);
    }
    const now = new Date().toISOString();
    must(await db().from("campaigns").update({ status: "active", launched_at: c.launched_at ?? now, initial_batch_approved_at: now, emergency_stopped_at: null, status_reason: null }).eq("id", id).select("id").single(), "launch");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.launched", entityType: "campaign", entityId: id, details: { leads: ids.length, daily_limit: c.approved_daily_send_limit } });
    revalidatePath(`/campaigns/${id}`);
    return `Launched for ${ids.length} lead(s). Sending starts in the next sending window, within ${c.approved_daily_send_limit}/day.`;
  });
}

export async function pauseCampaignAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").update({ status: "paused", paused_at: new Date().toISOString(), status_reason: "Paused by owner" }).eq("id", id).eq("status", "active").select("business_id").single(), "pause");
    await cancelJobs({ campaignId: id, types: ["email.send"] });
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.paused", entityType: "campaign", entityId: id });
    return "Paused";
  });
}

export async function resumeCampaignAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    if ((await getSettings()).global_emergency_stop) throw new BlockedError("Global emergency stop is on (Settings).", "emergency_stop");
    const c = must(await db().from("campaigns").select("*").eq("id", id).single(), "campaign");
    if (c.status !== "paused") throw new Error(`Campaign is ${c.status}`);
    if (!c.approved_at || c.approved_objective !== c.objective) throw new Error("The objective changed since approval. Approve the campaign again first.");
    if (!c.launched_at) throw new Error("This campaign was never launched. Use Launch.");
    must(await db().from("campaigns").update({ status: "active", paused_at: null, emergency_stopped_at: null, status_reason: null }).eq("id", id).select("id").single(), "resume");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.resumed", entityType: "campaign", entityId: id });
    return "Resumed";
  });
}

export async function emergencyStopAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const now = new Date().toISOString();
    const c = must(await db().from("campaigns").update({ status: "paused", paused_at: now, emergency_stopped_at: now, status_reason: "Emergency stop" }).eq("id", id).select("business_id").single(), "stop");
    await cancelJobs({ campaignId: id });
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.emergency_stop", entityType: "campaign", entityId: id });
    return "Emergency stop: all queued work for this campaign was cancelled";
  });
}

export async function deleteCampaignAction(id: string): Promise<ActionResult> {
  let ok = false;
  const r = await act(async () => {
    await requireOwner();
    const c = must(await db().from("campaigns").select("business_id, status").eq("id", id).single(), "campaign");
    if (c.status === "active") throw new Error("Pause the campaign before deleting it");
    await cancelJobs({ campaignId: id });
    const cls = (await db().from("campaign_leads").select("lead_id").eq("campaign_id", id)).data ?? [];
    if (cls.length) await db().from("leads").update({ status: "qualified" }).in("id", cls.map((x) => x.lead_id)).eq("status", "in_campaign");
    must(await db().from("campaigns").delete().eq("id", id).select("id"), "delete");
    await logActivity({ businessId: c.business_id, actor: "owner", action: "campaign.deleted", entityType: "campaign", entityId: id });
    ok = true;
  });
  if (!r.ok || !ok) return r;
  redirect("/campaigns");
}
