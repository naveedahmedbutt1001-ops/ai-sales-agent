import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { selectedBusinessId } from "@/lib/business-context";
import { PageHeader, Notice, Stat } from "@/components/ui/misc";
import { Card, CardContent } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton } from "@/components/app/action-form";
import { AutoRefresh } from "@/components/app/auto-refresh";
import { cn, fmtDate, relName, nowMs } from "@/lib/utils";
import { cancelJobAction, retryJobAction, runNowAction } from "./actions";

const STATUSES = ["pending", "processing", "failed", "completed", "cancelled"];

export default async function JobsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  await requireOwner();
  const sp = await searchParams;
  const selected = await selectedBusinessId();
  const status = STATUSES.includes(sp.status ?? "") ? sp.status! : null;
  let q = db().from("background_jobs").select("id, job_type, status, attempts, max_attempts, run_at, last_error, progress, created_at, completed_at, businesses(name)").order("created_at", { ascending: false }).limit(100);
  if (selected) q = q.eq("business_id", selected);
  if (status) q = q.eq("status", status);
  const [{ data }, settings, ...counts] = await Promise.all([
    q,
    db().from("application_settings").select("last_cron_at, last_cron_summary").eq("id", 1).single(),
    ...STATUSES.slice(0, 3).map((s) => db().from("background_jobs").select("id", { count: "exact", head: true }).eq("status", s)),
  ]);
  const lastCron = settings.data?.last_cron_at ? new Date(settings.data.last_cron_at) : null;
  const stale = !lastCron || nowMs() - lastCron.getTime() > 5 * 60_000;
  const busy = (counts[0].count ?? 0) + (counts[1].count ?? 0) > 0;
  return (
    <>
      {busy ? <AutoRefresh seconds={10} /> : null}
      <PageHeader title="Background Jobs" description="Long-running work (research, discovery, drafting, sending, inbox sync) runs in small batches each minute, triggered by the Hostinger cron job." actions={<ActionButton variant="outline" action={runNowAction}>Run a batch now</ActionButton>} />
      {stale ? <div className="mb-4"><Notice tone="warning">The scheduled processor last ran {lastCron ? fmtDate(lastCron) : "never"}. Check the cron job on Hostinger (see README → Cron). Until it runs, use “Run a batch now”.</Notice></div> : null}
      <div className="mb-4 grid gap-3 sm:grid-cols-4">
        <Stat label="Pending" value={counts[0].count ?? 0} />
        <Stat label="Processing" value={counts[1].count ?? 0} />
        <Stat label="Failed" value={counts[2].count ?? 0} />
        <Stat label="Last processor run" value={lastCron ? fmtDate(lastCron, { timeStyle: "short" }) : "never"} />
      </div>
      <div className="mb-3 flex gap-2 text-sm">
        {[null, ...STATUSES].map((s) => <Link key={s ?? "all"} href={s ? `/jobs?status=${s}` : "/jobs"} className={cn("rounded-md px-2 py-1", status === s ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>{s ?? "all"}</Link>)}
      </div>
      <Card>
        <CardContent className="pt-6">
          <Table>
            <THead><TR><TH>Job</TH>{!selected ? <TH>Business</TH> : null}<TH>Status</TH><TH>Attempts</TH><TH>Created</TH><TH>Detail</TH><TH /></TR></THead>
            <TBody>{(data ?? []).map((j) => {
              const p = (j.progress ?? {}) as { message?: string };
              return (
                <TR key={j.id}>
                  <TD className="font-mono text-xs">{j.job_type}</TD>
                  {!selected ? <TD>{relName(j.businesses) ?? "—"}</TD> : null}
                  <TD><StatusBadge status={j.status} /></TD>
                  <TD className="tabular-nums">{j.attempts}/{j.max_attempts}</TD>
                  <TD className="text-xs">{fmtDate(j.created_at)}{j.status === "pending" && new Date(j.run_at) > new Date() ? <span className="block text-muted-foreground">runs {fmtDate(j.run_at)}</span> : null}</TD>
                  <TD className="max-w-[360px] text-xs">{j.last_error ? <span className="text-destructive">{j.last_error}</span> : <span className="text-muted-foreground">{p.message ?? ""}</span>}</TD>
                  <TD className="text-right">
                    {["failed", "cancelled"].includes(j.status) ? <ActionButton size="sm" variant="ghost" action={retryJobAction.bind(null, j.id)}>Retry</ActionButton> : null}
                    {j.status === "pending" ? <ActionButton size="sm" variant="ghost" action={cancelJobAction.bind(null, j.id)}>Cancel</ActionButton> : null}
                  </TD>
                </TR>
              );
            })}</TBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}
