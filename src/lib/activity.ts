import "server-only";
import { db } from "@/lib/supabase/admin";

export async function logActivity(entry: {
  businessId?: string | null;
  actor: "owner" | "system" | "ai" | "cron";
  action: string;
  entityType?: string;
  entityId?: string | null;
  details?: Record<string, unknown>;
}) {
  const { error } = await db().from("activity_logs").insert({
    business_id: entry.businessId ?? null,
    actor: entry.actor,
    action: entry.action,
    entity_type: entry.entityType ?? null,
    entity_id: entry.entityId ?? null,
    details: entry.details ?? {},
  });
  if (error) console.error("activity log failed", error.message);
}
