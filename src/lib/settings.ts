import "server-only";
import { db, must } from "@/lib/supabase/admin";

export type ModelTier = "complex" | "standard" | "light";
export type AgentName =
  | "business_intel" | "icp" | "competitor_research" | "discovery_parser" | "person_extractor"
  | "prospect_research" | "email_writer" | "reply_classifier" | "reply_drafter" | "command";

export type AppSettings = {
  models: Record<ModelTier, string>;
  task_tiers: Record<AgentName, ModelTier>;
  max_output_tokens: number;
  monthly_ai_budget_usd: number;
  research_cache_days: number;
  crawl_cache_days: number;
  default_timezone: string;
  global_emergency_stop: boolean;
  /** Your own address: invited to every meeting for every business. */
  meeting_owner_email: string | null;
  /** Mailbox that sends meeting invites for every business. */
  invite_sender_integration_id: string | null;
};

export async function getSettings(): Promise<AppSettings> {
  const row = must(await db().from("application_settings").select("*").eq("id", 1).single(), "load settings");
  return {
    ...row,
    monthly_ai_budget_usd: Number(row.monthly_ai_budget_usd),
  } as AppSettings;
}
