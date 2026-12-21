"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";

/** Owner approval is what allows the calendar event (and its invitation email) to be created. */
export async function approveMeetingAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const m = must(await db().from("meetings").select("*").eq("id", id).single(), "meeting");
    if (m.status !== "proposed") throw new Error(`Meeting is ${m.status}`);
    let calendarId = m.calendar_integration_id;
    if (!calendarId) {
      calendarId = (await db().from("businesses").select("calendar_integration_id").eq("id", m.business_id).single()).data?.calendar_integration_id ?? null;
      if (!calendarId) throw new Error("Connect Google Calendar for this business on the Integrations page first");
    }
    const cal = must(await db().from("integrations").select("status").eq("id", calendarId).single(), "calendar");
    if (cal.status !== "active") throw new Error("The calendar connection is not active");
    if (new Date(m.start_at).getTime() < Date.now()) throw new Error("This time has already passed");
    must(await db().from("meetings").update({ approved_at: new Date().toISOString(), calendar_integration_id: calendarId, error: null }).eq("id", id).select("id").single(), "approve");
    await enqueue({ type: "meeting.book", businessId: m.business_id, payload: { meeting_id: id }, idempotencyKey: `book:${id}`, priority: 9, maxAttempts: 3 });
    await logActivity({ businessId: m.business_id, actor: "owner", action: "meeting.approved", entityType: "meeting", entityId: id });
    revalidatePath("/meetings");
    return "Approved — creating the calendar event";
  });
}

export async function cancelMeetingAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const m = must(await db().from("meetings").select("business_id, status, google_event_id").eq("id", id).single(), "meeting");
    if (m.status === "booked" && m.google_event_id) throw new Error("This meeting is already in your calendar. Cancel it in Google Calendar so the attendee is notified, then mark it here.");
    must(await db().from("meetings").update({ status: "cancelled" }).eq("id", id).select("id").single(), "cancel");
    await logActivity({ businessId: m.business_id, actor: "owner", action: "meeting.cancelled", entityType: "meeting", entityId: id });
    return "Cancelled";
  });
}

export async function markMeetingCancelledAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("meetings").update({ status: "cancelled" }).eq("id", id).select("id").single(), "cancel");
    return "Marked as cancelled";
  });
}
