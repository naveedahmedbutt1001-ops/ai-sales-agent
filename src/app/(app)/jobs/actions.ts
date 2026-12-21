"use server";
import { act, type ActionResult } from "@/lib/action";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { cronTick } from "@/lib/jobs/tick";

export async function retryJobAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("background_jobs").update({ status: "pending", attempts: 0, run_at: new Date().toISOString(), last_error: null, locked_by: null, locked_until: null, completed_at: null }).eq("id", id).in("status", ["failed", "cancelled"]).select("id").single(), "retry");
    return "Queued for retry";
  });
}

export async function cancelJobAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("background_jobs").update({ status: "cancelled", completed_at: new Date().toISOString() }).eq("id", id).eq("status", "pending").select("id").single(), "cancel");
    return "Cancelled";
  });
}

/** Runs one bounded batch now (same code path as the cron endpoint). */
export async function runNowAction(): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const r = await cronTick({ timeBudgetMs: 40_000, batchSize: 4 });
    const b = r.batch;
    return `Claimed ${b.claimed} job(s): ${b.completed} done, ${b.retried} retrying, ${b.failed} failed, ${b.deferred} deferred`;
  });
}
