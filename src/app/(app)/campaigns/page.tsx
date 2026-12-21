import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { fmtDate, pct, relName } from "@/lib/utils";

export default async function CampaignsPage() {
  await requireOwner();
  const selected = await selectedBusinessId();
  let q = db().from("campaigns").select("id, name, status, objective, daily_send_limit, approved_daily_send_limit, launched_at, created_at, status_reason, business_id, businesses(name)").order("created_at", { ascending: false });
  if (selected) q = q.eq("business_id", selected);
  const { data } = await q;
  const ids = (data ?? []).map((c) => c.id);
  const stats = ids.length ? (await db().from("campaign_stats").select("*").in("campaign_id", ids)).data ?? [] : [];
  const byId = new Map(stats.map((s) => [s.campaign_id, s]));
  return (
    <>
      <PageHeader title="Campaigns" description="Draft → Researching → Awaiting approval → Ready → Active. You approve the campaign and the first batch; the agent never sends without that." actions={<Button asChild><Link href="/campaigns/new">New campaign</Link></Button>} />
      <Card>
        <CardContent className="pt-6">
          {!data?.length ? <EmptyState title="No campaigns yet" description="Create a campaign once you have leads with email addresses."><Button asChild><Link href="/campaigns/new">New campaign</Link></Button></EmptyState> : (
            <Table>
              <THead><TR><TH>Campaign</TH>{!selected ? <TH>Business</TH> : null}<TH>Status</TH><TH>Leads</TH><TH>Sent</TH><TH>Replied</TH><TH>Positive</TH><TH>Bounced</TH><TH>Meetings</TH><TH>Limit/day</TH><TH>Created</TH></TR></THead>
              <TBody>{data.map((c) => {
                const s = byId.get(c.id) as Record<string, number> | undefined;
                return (
                  <TR key={c.id}>
                    <TD><Link className="font-medium hover:underline" href={`/campaigns/${c.id}`}>{c.name}</Link><span className="block max-w-[320px] truncate text-xs text-muted-foreground">{c.status_reason ?? c.objective}</span></TD>
                    {!selected ? <TD>{relName(c.businesses)}</TD> : null}
                    <TD><StatusBadge status={c.status} /></TD>
                    <TD className="tabular-nums">{s?.leads ?? 0}</TD>
                    <TD className="tabular-nums">{s?.sent ?? 0}</TD>
                    <TD className="tabular-nums">{s?.replied ?? 0} <span className="text-xs text-muted-foreground">{pct(Number(s?.replied ?? 0), Number(s?.contacted ?? 0))}</span></TD>
                    <TD className="tabular-nums">{s?.positive ?? 0}</TD>
                    <TD className="tabular-nums">{s?.bounced ?? 0}</TD>
                    <TD className="tabular-nums">{s?.meetings ?? 0}</TD>
                    <TD className="tabular-nums">{c.approved_daily_send_limit ?? "—"}{c.approved_daily_send_limit != null && c.daily_send_limit > c.approved_daily_send_limit ? <span className="block text-xs text-warning">→ {c.daily_send_limit} pending</span> : null}</TD>
                    <TD className="text-xs text-muted-foreground">{fmtDate(c.created_at, { dateStyle: "medium" })}</TD>
                  </TR>
                );
              })}</TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}
