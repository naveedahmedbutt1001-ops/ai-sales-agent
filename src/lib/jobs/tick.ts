import "server-only";
import { db } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { runBatch, type BatchSummary } from "@/lib/jobs/runner";
import { HANDLERS } from "@/lib/jobs/handlers";
import { scheduleDueSends } from "@/lib/jobs/handlers/sending";
import { watchInbox } from "@/lib/google/gmail";
import { SENDER_PROVIDERS } from "@/lib/senders";

const SYNC_EVERY_MIN = 5;

/** Recurring, deterministic scheduling done on every cron invocation. */
export async function scheduleRecurring(now = new Date()) {
  const bucket = Math.floor(now.getTime() / (SYNC_EVERY_MIN * 60_000));
  const gmail = await db().from("integrations").select("id, provider, sync_state").in("provider", [...SENDER_PROVIDERS]).eq("status", "active");
  for (const g of gmail.data ?? []) {
    await enqueue({ type: "inbox.sync", businessId: null, payload: { integration_id: g.id }, idempotencyKey: `sync:${g.id}:${bucket}`, priority: 7, maxAttempts: 3 });
    if (g.provider !== "gmail") continue;
    // Optional Gmail push (Pub/Sub). Polling above remains the reliable fallback.
    const topic = process.env.GMAIL_PUBSUB_TOPIC;
    const st = (g.sync_state ?? {}) as { watch_expiration?: string };
    if (topic && (!st.watch_expiration || Number(st.watch_expiration) - now.getTime() < 86400_000)) {
      try {
        const w = await watchInbox(g.id, topic);
        await db().from("integrations").update({ sync_state: { ...(g.sync_state as object), watch_expiration: w.expiration } }).eq("id", g.id);
      } catch (e) {
        await db().from("integrations").update({ last_error: `Gmail watch failed: ${e instanceof Error ? e.message.slice(0, 200) : e}` }).eq("id", g.id);
      }
    }
  }
  const yesterday = new Date(now.getTime() - 86400_000).toISOString().slice(0, 10);
  await enqueue({ type: "analytics.snapshot", businessId: null, payload: { day: yesterday }, idempotencyKey: `snapshot:${yesterday}`, priority: -5 });
  const sends = await scheduleDueSends(now);
  return { sends };
}

export async function cronTick(opts: { timeBudgetMs: number; batchSize: number }): Promise<{ schedule: unknown; batch: BatchSummary }> {
  const started = Date.now();
  let schedule: unknown;
  try {
    schedule = await scheduleRecurring();
  } catch (e) {
    schedule = { error: e instanceof Error ? e.message : String(e) };
  }
  const batch = await runBatch(HANDLERS, { timeBudgetMs: Math.max(5000, opts.timeBudgetMs - (Date.now() - started)), batchSize: opts.batchSize });
  await db().from("application_settings").update({
    last_cron_at: new Date().toISOString(),
    last_cron_summary: { claimed: batch.claimed, completed: batch.completed, failed: batch.failed, retried: batch.retried, deferred: batch.deferred, ms: batch.elapsedMs },
  }).eq("id", 1);
  return { schedule, batch };
}
