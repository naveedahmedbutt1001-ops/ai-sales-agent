"use server";
import { act, type ActionResult } from "@/lib/action";
import { isSenderProvider } from "@/lib/senders";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";
import { cancelJobs } from "@/lib/jobs/queue";
import { fnum, fstr } from "@/lib/form";
import type { AgentName, ModelTier } from "@/lib/settings";

const AGENTS: AgentName[] = ["business_intel", "icp", "competitor_research", "discovery_parser", "person_extractor", "prospect_research", "email_writer", "reply_classifier", "reply_drafter", "command"];
const TIERS: ModelTier[] = ["complex", "standard", "light"];

export async function saveAiSettingsAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const models = Object.fromEntries(TIERS.map((t) => {
      const m = fstr(fd, `model_${t}`);
      if (!m || !/^claude-[a-z0-9.-]+$/.test(m)) throw new Error(`Invalid model id for ${t}`);
      return [t, m];
    }));
    const task_tiers = Object.fromEntries(AGENTS.map((a) => {
      const t = fstr(fd, `tier_${a}`) as ModelTier | null;
      return [a, t && TIERS.includes(t) ? t : "standard"];
    }));
    let tz = fstr(fd, "default_timezone") ?? "Europe/London";
    try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); } catch { throw new Error(`Unknown time zone ${tz}`); }
    const owner = fstr(fd, "meeting_owner_email")?.toLowerCase() ?? null;
    if (owner && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(owner)) throw new Error(`Not a valid email: ${owner}`);
    must(await db().from("application_settings").update({
      models, task_tiers,
      max_output_tokens: Math.max(256, Math.min(64000, fnum(fd, "max_output_tokens", 8000))),
      monthly_ai_budget_usd: Math.max(0, fnum(fd, "monthly_ai_budget_usd", 25)),
      research_cache_days: Math.max(1, Math.min(365, fnum(fd, "research_cache_days", 30))),
      crawl_cache_days: Math.max(1, Math.min(365, fnum(fd, "crawl_cache_days", 14))),
      default_timezone: (tz = tz),
      meeting_owner_email: owner,
      invite_sender_integration_id: await inviteSender(fstr(fd, "invite_sender_integration_id")),
    }).eq("id", 1).select("id").single(), "save settings");
    await logActivity({ actor: "owner", action: "settings.ai_updated", details: { models } });
    revalidatePath("/settings");
    return "Settings saved";
  });
}

async function inviteSender(id: string | null) {
  if (!id) return null;
  const s = must(await db().from("integrations").select("provider, status, account_email").eq("id", id).single(), "invite mailbox");
  if (!isSenderProvider(s.provider)) throw new Error("Invites can only be sent from a connected mailbox");
  if (s.status !== "active") throw new Error(`${s.account_email} is not approved yet`);
  return id;
}

export async function setEmergencyStopAction(on: boolean): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("application_settings").update({ global_emergency_stop: on }).eq("id", 1).select("id").single(), "emergency stop");
    if (on) {
      await cancelJobs({ types: ["email.send", "meeting.book"] });
      await db().from("campaigns").update({ status: "paused", paused_at: new Date().toISOString(), emergency_stopped_at: new Date().toISOString(), status_reason: "Global emergency stop" }).eq("status", "active");
    }
    await logActivity({ actor: "owner", action: on ? "settings.emergency_stop_on" : "settings.emergency_stop_off" });
    revalidatePath("/", "layout");
    return on ? "Emergency stop ON: all active campaigns paused and queued sends cancelled" : "Emergency stop off. Resume campaigns individually.";
  });
}

export async function addSuppressionAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const v = fstr(fd, "value")?.toLowerCase();
    if (!v) throw new Error("Enter an email or domain");
    const isEmail = v.includes("@");
    if (!isEmail && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(v)) throw new Error("Not a valid email or domain");
    const businessId = fstr(fd, "business_id");
    const r = await db().from("suppression_list").insert({ business_id: businessId, email: isEmail ? v : null, domain: isEmail ? null : v, reason: "manual", source: "settings" });
    if (r.error && r.error.code !== "23505") throw new Error(r.error.message);
    await logActivity({ businessId, actor: "owner", action: "suppression.added", details: { value: v } });
    return "Added to suppression list";
  });
}

export async function removeSuppressionAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const r = must(await db().from("suppression_list").delete().eq("id", id).select("email, domain, business_id").single(), "remove");
    await logActivity({ businessId: r.business_id, actor: "owner", action: "suppression.removed", details: { value: r.email ?? r.domain } });
    return "Removed";
  });
}
