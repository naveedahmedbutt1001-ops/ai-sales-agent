import "server-only";
import { randomUUID } from "node:crypto";
import { db, must } from "@/lib/supabase/admin";
import type { Job } from "@/lib/jobs/queue";
import type { JobOutcome } from "@/lib/jobs/runner";
import { createEvent } from "@/lib/calendar";
import { emailInvite } from "@/lib/meetings";
import { logActivity } from "@/lib/activity";

/** meeting.book — runs only for meetings the owner approved. */
export async function bookMeeting(job: Job): Promise<JobOutcome> {
  const m = must(await db().from("meetings").select("*").eq("id", String(job.payload.meeting_id)).single(), "meeting");
  if (m.status === "booked") return { kind: "done", result: { already: true } };
  if (!m.approved_at) return { kind: "done", result: { skipped: "not approved" } };
  if (m.booking_method === "email_invite") {
    try {
      const sent = await emailInvite(m.id, "REQUEST");
      await db().from("meetings").update({ status: "booked", ics_uid: sent.uid, ics_sequence: sent.sequence, invite_message_id: sent.messageId, sender_integration_id: sent.senderId, error: null }).eq("id", m.id);
      if (m.lead_id) await db().from("leads").update({ status: "meeting" }).eq("id", m.lead_id);
      await logActivity({ businessId: m.business_id, actor: "system", action: "meeting.invite_sent", entityType: "meeting", entityId: m.id, details: { start: m.start_at, to: sent.recipients } });
      return { kind: "done", result: { invited: sent.recipients } };
    } catch (e) {
      await db().from("meetings").update({ error: e instanceof Error ? e.message : String(e) }).eq("id", m.id);
      throw e;
    }
  }
  if (!m.calendar_integration_id) throw new Error("No calendar connected for this business");
  const biz = (await db().from("businesses").select("meeting_invitees").eq("id", m.business_id).single()).data;
  try {
    const ev = await createEvent(m.calendar_integration_id, {
      summary: m.title, description: m.description ?? undefined, start: new Date(m.start_at), end: new Date(m.end_at),
      timeZone: m.timezone, attendeeEmail: m.attendee_email, extraAttendees: (biz?.meeting_invitees as string[] | null) ?? [], requestId: randomUUID(),
    });
    const meet = ev.meetLink;
    await db().from("meetings").update({ status: "booked", google_event_id: ev.id, html_link: ev.htmlLink, meet_link: meet, error: null }).eq("id", m.id);
    if (m.lead_id) await db().from("leads").update({ status: "meeting" }).eq("id", m.lead_id);
    await logActivity({ businessId: m.business_id, actor: "system", action: "meeting.booked", entityType: "meeting", entityId: m.id, details: { start: m.start_at, attendee: m.attendee_email } });
    return { kind: "done", result: { event_id: ev.id } };
  } catch (e) {
    await db().from("meetings").update({ error: e instanceof Error ? e.message : String(e) }).eq("id", m.id);
    throw e;
  }
}

/** analytics.snapshot — daily counts per business from real rows. */
export async function analyticsSnapshot(job: Job): Promise<JobOutcome> {
  const day = String(job.payload.day ?? new Date(Date.now() - 86400_000).toISOString().slice(0, 10));
  const from = `${day}T00:00:00Z`;
  const to = new Date(new Date(from).getTime() + 86400_000).toISOString();
  const businesses = must(await db().from("businesses").select("id"), "businesses");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Q = any;
  const count = async (table: string, businessId: string, col: string, extra?: (q: Q) => Q) => {
    let q = db().from(table).select("id", { count: "exact", head: true }).eq("business_id", businessId).gte(col, from).lt(col, to);
    if (extra) q = extra(q);
    return (await q).count ?? 0;
  };
  for (const b of businesses) {
    const cls = (await db().from("reply_classifications").select("category").eq("business_id", b.id).gte("created_at", from).lt("created_at", to)).data ?? [];
    const cost = (await db().from("agent_runs").select("cost_usd").eq("business_id", b.id).gte("created_at", from).lt("created_at", to)).data ?? [];
    const row = {
      business_id: b.id, day,
      companies_added: await count("companies", b.id, "created_at"),
      leads_added: await count("leads", b.id, "created_at"),
      emails_sent: await count("email_messages", b.id, "sent_at", (q) => q.eq("direction", "outbound").eq("status", "sent")),
      replies: cls.filter((c) => !["out_of_office", "automatic_response", "bounce"].includes(c.category)).length,
      positive_replies: cls.filter((c) => ["interested", "pricing_request", "more_information", "meeting_requested", "referral"].includes(c.category)).length,
      bounces: cls.filter((c) => c.category === "bounce").length,
      unsubscribes: cls.filter((c) => c.category === "unsubscribe").length,
      meetings_booked: await count("meetings", b.id, "created_at", (q) => q.eq("status", "booked")),
      ai_cost_usd: cost.reduce((s, r) => s + Number(r.cost_usd), 0),
    };
    await db().from("analytics_daily").upsert(row, { onConflict: "business_id,day" });
  }
  return { kind: "done", result: { day, businesses: businesses.length } };
}
