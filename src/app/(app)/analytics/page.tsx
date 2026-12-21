import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { totals } from "@/lib/analytics";
import { PageHeader, Stat, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { cn, fmtNum, pct, nowMs } from "@/lib/utils";

const PERIODS = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["all", "All time"]] as const;

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ p?: string }> }) {
  await requireOwner();
  const sp = await searchParams;
  const period = PERIODS.some(([k]) => k === sp.p) ? sp.p! : "30";
  const since = period === "all" ? null : new Date(nowMs() - Number(period) * 86400_000);
  const [businesses, selected] = await Promise.all([listBusinesses(), selectedBusinessId()]);
  const t = await totals(selected, since);
  const perBiz = selected ? [] : await Promise.all(businesses.map(async (b) => ({ b, t: await totals(b.id, since) })));
  let cq = db().from("campaign_stats").select("*").order("sent", { ascending: false }).limit(50);
  if (selected) cq = cq.eq("business_id", selected);
  const campaigns = (await cq).data ?? [];
  let dq = db().from("analytics_daily").select("day, emails_sent, replies, positive_replies, bounces, meetings_booked, ai_cost_usd").order("day", { ascending: false }).limit(selected ? 30 : 300);
  if (selected) dq = dq.eq("business_id", selected);
  const daily = (await dq).data ?? [];
  const byDay = new Map<string, { sent: number; replies: number; positive: number; bounces: number; meetings: number; cost: number }>();
  for (const d of daily) {
    const x = byDay.get(d.day) ?? { sent: 0, replies: 0, positive: 0, bounces: 0, meetings: 0, cost: 0 };
    x.sent += d.emails_sent; x.replies += d.replies; x.positive += d.positive_replies; x.bounces += d.bounces; x.meetings += d.meetings_booked; x.cost += Number(d.ai_cost_usd);
    byDay.set(d.day, x);
  }
  const days = [...byDay.entries()].slice(0, 30);

  return (
    <>
      <PageHeader title="Analytics" description="Counts come straight from your database: emails actually sent, replies actually classified, meetings actually booked." />
      <div className="mb-4 flex gap-2 text-sm">{PERIODS.map(([k, l]) => <Link key={k} href={`/analytics?p=${k}`} className={cn("rounded-md px-2 py-1", period === k ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>{l}</Link>)}</div>
      <div className="mb-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Companies found" value={fmtNum(t.companies)} />
        <Stat label="Leads" value={fmtNum(t.leads)} hint={`${fmtNum(t.contactsWithEmail)} emails found`} />
        <Stat label="Emails sent" value={fmtNum(t.sent)} />
        <Stat label="Replies" value={fmtNum(t.replied)} hint={`${pct(t.replied, t.sent)} of sent · ${t.positive} positive`} />
        <Stat label="Bounces / unsubscribes" value={`${t.bounces} / ${t.unsubscribes}`} hint={`bounce rate ${pct(t.bounces, t.sent)}`} />
        <Stat label="Meetings booked" value={t.meetings} hint={`AI cost $${fmtNum(t.aiCost, 2)}`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {!selected ? (
          <Card>
            <CardHeader><CardTitle>By business</CardTitle></CardHeader>
            <CardContent>
              {!perBiz.length ? <EmptyState title="No businesses yet" /> : (
                <Table>
                  <THead><TR><TH>Business</TH><TH>Leads</TH><TH>Sent</TH><TH>Replies</TH><TH>Positive</TH><TH>Meetings</TH><TH>AI $</TH></TR></THead>
                  <TBody>{perBiz.map(({ b, t: x }) => <TR key={b.id}><TD className="font-medium">{b.name}</TD><TD className="tabular-nums">{x.leads}</TD><TD className="tabular-nums">{x.sent}</TD><TD className="tabular-nums">{x.replied} <span className="text-xs text-muted-foreground">{pct(x.replied, x.sent)}</span></TD><TD className="tabular-nums">{x.positive}</TD><TD className="tabular-nums">{x.meetings}</TD><TD className="tabular-nums">{fmtNum(x.aiCost, 2)}</TD></TR>)}</TBody>
                </Table>
              )}
            </CardContent>
          </Card>
        ) : null}
        <Card>
          <CardHeader><CardTitle>Reply categories</CardTitle><CardDescription>Latest classification of each reply in the period.</CardDescription></CardHeader>
          <CardContent>
            {!Object.keys(t.categories).length ? <p className="text-sm text-muted-foreground">No replies yet.</p> : (
              <Table>
                <THead><TR><TH>Category</TH><TH>Replies</TH><TH>Share</TH></TR></THead>
                <TBody>{Object.entries(t.categories).sort((a, b) => b[1] - a[1]).map(([k, v]) => {
                  const all = Object.values(t.categories).reduce((a, b) => a + b, 0);
                  return <TR key={k}><TD>{k.replace(/_/g, " ")}</TD><TD className="tabular-nums">{v}</TD><TD className="tabular-nums">{pct(v, all)}</TD></TR>;
                })}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Campaigns</CardTitle></CardHeader>
          <CardContent>
            {!campaigns.length ? <p className="text-sm text-muted-foreground">No campaigns yet.</p> : (
              <Table>
                <THead><TR><TH>Campaign</TH><TH>Status</TH><TH>Leads</TH><TH>Sent</TH><TH>Reply rate</TH><TH>Positive</TH><TH>Bounce rate</TH><TH>Unsubscribed</TH><TH>Meetings</TH></TR></THead>
                <TBody>{campaigns.map((c) => (
                  <TR key={c.campaign_id}>
                    <TD><Link className="font-medium hover:underline" href={`/campaigns/${c.campaign_id}`}>{c.name}</Link></TD><TD><StatusBadge status={c.status} /></TD>
                    <TD className="tabular-nums">{c.leads}</TD><TD className="tabular-nums">{c.sent}</TD><TD className="tabular-nums">{pct(c.replied, c.contacted)}</TD><TD className="tabular-nums">{c.positive}</TD>
                    <TD className="tabular-nums">{pct(c.bounced, c.contacted)}</TD><TD className="tabular-nums">{c.unsubscribed}</TD><TD className="tabular-nums">{c.meetings}</TD>
                  </TR>
                ))}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Daily history</CardTitle><CardDescription>From the nightly snapshot (yesterday and earlier).</CardDescription></CardHeader>
          <CardContent>
            {!days.length ? <p className="text-sm text-muted-foreground">No daily snapshots yet. The first one is taken after the processor has run for a day.</p> : (
              <Table>
                <THead><TR><TH>Day</TH><TH>Sent</TH><TH>Replies</TH><TH>Positive</TH><TH>Bounces</TH><TH>Meetings</TH><TH>AI $</TH></TR></THead>
                <TBody>{days.map(([d, x]) => <TR key={d}><TD className="tabular-nums">{d}</TD><TD className="tabular-nums">{x.sent}</TD><TD className="tabular-nums">{x.replies}</TD><TD className="tabular-nums">{x.positive}</TD><TD className="tabular-nums">{x.bounces}</TD><TD className="tabular-nums">{x.meetings}</TD><TD className="tabular-nums">{fmtNum(x.cost, 2)}</TD></TR>)}</TBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
