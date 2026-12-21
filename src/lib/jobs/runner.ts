import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/supabase/admin";
import type { Job, JobType } from "@/lib/jobs/queue";
import { BlockedError, ConfigurationRequiredError, RetryableError, errorMessage } from "@/lib/errors";

export type JobOutcome =
  | { kind: "done"; result?: Record<string, unknown> }
  | { kind: "defer"; until: Date; note: string };

export type JobHandler = (job: Job) => Promise<JobOutcome | void>;

export type BatchSummary = {
  worker: string;
  claimed: number;
  completed: number;
  retried: number;
  failed: number;
  deferred: number;
  elapsedMs: number;
  errors: { id: string; type: string; error: string }[];
};

/**
 * Claim and process jobs until the time budget is spent, then exit.
 * Each claim is a short transaction; slow work (Claude, HTTP) happens
 * outside any transaction. A crashed invocation's jobs are re-claimed
 * once their lease expires.
 */
export async function runBatch(
  handlers: Partial<Record<JobType, JobHandler>>,
  opts: { timeBudgetMs: number; batchSize: number; leaseSeconds?: number; types?: JobType[] },
): Promise<BatchSummary> {
  const worker = `w-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const summary: BatchSummary = { worker, claimed: 0, completed: 0, retried: 0, failed: 0, deferred: 0, elapsedMs: 0, errors: [] };
  const lease = opts.leaseSeconds ?? 150;

  while (Date.now() - started < opts.timeBudgetMs) {
    const res = await db().rpc("claim_jobs", {
      p_worker: worker,
      p_limit: opts.batchSize,
      p_lease_seconds: lease,
      p_job_types: opts.types ?? null,
    });
    if (res.error) throw new Error(`claim_jobs: ${res.error.message}`);
    const jobs = (res.data ?? []) as Job[];
    if (!jobs.length) break;
    summary.claimed += jobs.length;

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      // Out of time: hand unstarted jobs back without spending an attempt.
      if (Date.now() - started > opts.timeBudgetMs) {
        for (const left of jobs.slice(i)) {
          await db().rpc("defer_job", { p_id: left.id, p_worker: worker, p_run_at: new Date().toISOString(), p_note: "time budget" });
        }
        break;
      }
      const handler = handlers[job.job_type];
      if (!handler) {
        await db().rpc("fail_job", { p_id: job.id, p_worker: worker, p_error: `No handler for ${job.job_type}`, p_retryable: false });
        summary.failed++;
        continue;
      }
      try {
        const outcome = (await handler(job)) ?? { kind: "done" as const };
        if (outcome.kind === "defer") {
          await db().rpc("defer_job", { p_id: job.id, p_worker: worker, p_run_at: outcome.until.toISOString(), p_note: outcome.note });
          summary.deferred++;
        } else {
          await db().rpc("complete_job", { p_id: job.id, p_worker: worker, p_result: outcome.result ?? null });
          summary.completed++;
        }
      } catch (e) {
        const msg = errorMessage(e);
        const retryable = !(e instanceof ConfigurationRequiredError || e instanceof BlockedError) &&
          !(e instanceof Error && /violates|invalid input|not found/i.test(msg) && !(e instanceof RetryableError));
        const base = e instanceof RetryableError && e.retryAfterSeconds ? e.retryAfterSeconds : 30;
        const r = await db().rpc("fail_job", {
          p_id: job.id,
          p_worker: worker,
          p_error: msg,
          p_details: { name: e instanceof Error ? e.name : "Error", integration: e instanceof ConfigurationRequiredError ? e.integration : null },
          p_retryable: retryable,
          p_base_seconds: base,
        });
        if (r.data === "retry_scheduled") summary.retried++;
        else summary.failed++;
        summary.errors.push({ id: job.id, type: job.job_type, error: msg.slice(0, 300) });
      }
    }
  }
  summary.elapsedMs = Date.now() - started;
  return summary;
}
