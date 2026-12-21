import "server-only";
import { db } from "@/lib/supabase/admin";

export type JobType =
  | "business.analyze" | "business.competitors" | "icp.generate"
  | "discovery.run" | "company.enrich" | "contact.verify" | "lead.score"
  | "prospect.research" | "campaign.prepare" | "email.generate" | "email.send"
  | "inbox.sync" | "reply.classify" | "meeting.book" | "analytics.snapshot" | "command.run";

export type Job = {
  id: string;
  job_type: JobType;
  business_id: string | null;
  campaign_id: string | null;
  payload: Record<string, unknown>;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_at: string;
  locked_by: string | null;
  idempotency_key: string | null;
  parent_job_id: string | null;
  progress: Record<string, unknown>;
  created_at: string;
};

export async function enqueue(input: {
  type: JobType;
  businessId: string | null;
  payload?: Record<string, unknown>;
  campaignId?: string | null;
  priority?: number;
  runAt?: Date;
  maxAttempts?: number;
  idempotencyKey?: string | null;
  parentJobId?: string | null;
}): Promise<string> {
  const res = await db().rpc("enqueue_job", {
    p_job_type: input.type,
    p_business_id: input.businessId,
    p_payload: input.payload ?? {},
    p_campaign_id: input.campaignId ?? null,
    p_priority: input.priority ?? 0,
    p_run_at: (input.runAt ?? new Date()).toISOString(),
    p_max_attempts: input.maxAttempts ?? 5,
    p_idempotency_key: input.idempotencyKey ?? null,
    p_parent_job_id: input.parentJobId ?? null,
  });
  if (res.error) throw new Error(`enqueue ${input.type}: ${res.error.message}`);
  return res.data as string;
}

export async function setProgress(jobId: string, progress: { done?: number; total?: number; message?: string }) {
  await db().from("background_jobs").update({ progress }).eq("id", jobId);
}

export async function cancelJobs(filter: { businessId?: string; campaignId?: string; types?: JobType[] }) {
  let q = db().from("background_jobs").update({ status: "cancelled", completed_at: new Date().toISOString() }).eq("status", "pending");
  if (filter.businessId) q = q.eq("business_id", filter.businessId);
  if (filter.campaignId) q = q.eq("campaign_id", filter.campaignId);
  if (filter.types?.length) q = q.in("job_type", filter.types);
  const res = await q;
  if (res.error) throw new Error(res.error.message);
}
