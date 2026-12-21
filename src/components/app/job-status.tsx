import { db } from "@/lib/supabase/admin";
import { StatusBadge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/misc";
import { AutoRefresh } from "@/components/app/auto-refresh";
import { fmtDate } from "@/lib/utils";

/** Shows recent jobs of given types for a business; auto-refreshes while any are running. */
export async function JobStatus({ businessId, types, limit = 5 }: { businessId: string | null; types: string[]; limit?: number }) {
  let q = db().from("background_jobs").select("id, job_type, status, progress, attempts, max_attempts, last_error, created_at, run_at").in("job_type", types).order("created_at", { ascending: false }).limit(limit);
  if (businessId) q = q.eq("business_id", businessId);
  const { data } = await q;
  const jobs = data ?? [];
  if (!jobs.length) return null;
  const running = jobs.some((j) => j.status === "pending" || j.status === "processing");
  return (
    <div className="grid gap-2 rounded-lg border bg-muted/30 p-3 text-sm">
      {running ? <AutoRefresh seconds={5} /> : null}
      {jobs.map((j) => {
        const p = (j.progress ?? {}) as { done?: number; total?: number; message?: string };
        return (
          <div key={j.id} className="grid gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={j.status} />
              <span className="font-medium">{j.job_type}</span>
              <span className="text-xs text-muted-foreground">{fmtDate(j.created_at)}{j.status === "pending" && j.attempts > 0 ? ` · retry ${j.attempts}/${j.max_attempts} at ${fmtDate(j.run_at, { timeStyle: "short" })}` : ""}</span>
            </div>
            {p.message ? <p className="text-xs text-muted-foreground">{p.message}</p> : null}
            {p.total ? <Progress value={((p.done ?? 0) / p.total) * 100} /> : null}
            {j.last_error && j.status !== "completed" ? <p className="text-xs text-destructive">{j.last_error}</p> : null}
          </div>
        );
      })}
      {running ? <p className="text-xs text-muted-foreground">Jobs run in the background every minute via the scheduled processor, even with this page closed.</p> : null}
    </div>
  );
}
