import "server-only";
import { db } from "@/lib/supabase/admin";

export type Totals = {
  companies: number; leads: number; contactsWithEmail: number; sent: number; replied: number; positive: number;
  bounces: number; unsubscribes: number; meetings: number; aiCost: number; categories: Record<string, number>;
};

const POSITIVE = ["interested", "pricing_request", "more_information", "meeting_requested", "referral"];
const NOT_REPLY = ["out_of_office", "automatic_response", "bounce"];

/** Live totals from real rows, optionally for one business and since a date. */
export async function totals(businessId: string | null, since: Date | null): Promise<Totals> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scope = (q: any, col = "created_at") => {
    if (businessId) q = q.eq("business_id", businessId);
    if (since) q = q.gte(col, since.toISOString());
    return q;
  };
  const head = { count: "exact" as const, head: true };
  const [companies, leads, contacts, sent, meetings, cls, runs] = await Promise.all([
    scope(db().from("companies").select("id", head)),
    scope(db().from("leads").select("id", head)),
    scope(db().from("contacts").select("id", head).eq("contact_type", "email")),
    scope(db().from("email_messages").select("id", head).eq("direction", "outbound").eq("status", "sent"), "sent_at"),
    scope(db().from("meetings").select("id", head).eq("status", "booked")),
    scope(db().from("reply_classifications").select("reply_id, category, created_at").order("created_at", { ascending: false }).limit(20000)),
    scope(db().from("agent_runs").select("cost_usd").limit(50000)),
  ]);
  // Latest classification per reply counts.
  const latest = new Map<string, string>();
  for (const c of (cls.data ?? []) as { reply_id: string; category: string }[]) if (!latest.has(c.reply_id)) latest.set(c.reply_id, c.category);
  const categories: Record<string, number> = {};
  for (const cat of latest.values()) categories[cat] = (categories[cat] ?? 0) + 1;
  const cats = [...latest.values()];
  return {
    companies: companies.count ?? 0, leads: leads.count ?? 0, contactsWithEmail: contacts.count ?? 0, sent: sent.count ?? 0,
    replied: cats.filter((c) => !NOT_REPLY.includes(c)).length, positive: cats.filter((c) => POSITIVE.includes(c)).length,
    bounces: categories.bounce ?? 0, unsubscribes: categories.unsubscribe ?? 0, meetings: meetings.count ?? 0,
    aiCost: ((runs.data ?? []) as { cost_usd: number }[]).reduce((a, r) => a + Number(r.cost_usd), 0), categories,
  };
}
