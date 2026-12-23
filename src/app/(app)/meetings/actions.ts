"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { emailInvite, inviteSenderFor } from "@/lib/meetings";

/** Owner approval is what allows the calendar event (and its invitation email) to be created. */
export async function approveMeetingAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const m = must(await db().from("meetings").select("*").eq("id", id).single(), "meeting");
    if (m.status !== "proposed") throw new Error(`Meeting is ${m.status}`);
    if (new Date(m.start_at).getTime() < Date.now()) throw new Error("This time has already passed");
    const b = must(await db().from("businesses").select("name, booking_mode, calendar_integration_id, default_sender_integration_id").eq("id", m.business_id).single(), "business");
    const clash = await db().from("meetings").select("id").eq("business_id", m.business_id).neq("id", id).neq("status", "cancelled").not("approved_at", "is", null).lt("start_at", m.end_at).gt("end_at", m.start_at).limit(1).maybeSingle();
    if (clash.data) throw new Error(`Another approved ${b.name} meeting already takes this time. Pick a different slot.`);
    let calendarId: string | null = null;
    let inviteSender: string | null = null;
    if (b.booking_mode === "calendar") {
      calendarId = m.calendar_integration_id ?? b.calendar_integration_id;
      if (!calendarId) throw new Error(`Choose a calendar for ${b.name} on its Profile, or switch it to "Email invites from available hours"`);
      const cal = must(await db().from("integrations").select("status").eq("id", calendarId).single(), "calendar");
      if (cal.status !== "active") throw new Error("The calendar connection is not active");
    } else {
      inviteSender = await inviteSenderFor(b.default_sender_integration_id);
      if (!inviteSender) throw new Error("Choose the mailbox that sends meeting invites in Settings first");
      const s = must(await db().from("integrations").select("status, account_email").eq("id", inviteSender).single(), "sender");
      if (s.status !== "active") throw new Error(`The sending mailbox ${s.account_email} is not approved yet`);
    }
    must(await db().from("meetings").update({
      approved_at: new Date().toISOString(), calendar_integration_id: calendarId, error: null,
      booking_method: b.booking_mode === "calendar" ? "calendar" : "email_invite",
      sender_integration_id: b.booking_mode === "calendar" ? null : inviteSender,
    }).eq("id", id).select("id").single(), "approve");
    await enqueue({ type: "meeting.book", businessId: m.business_id, payload: { meeting_id: id }, idempotencyKey: `book:${id}`, priority: 9, maxAttempts: 3 });
    await logActivity({ businessId: m.business_id, actor: "owner", action: "meeting.approved", entityType: "meeting", entityId: id });
    revalidatePath("/meetings");
    return b.booking_mode === "calendar" ? "Approved — creating the calendar event" : "Approved — emailing the calendar invite";
  });
}

export async function cancelMeetingAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const m = must(await db().from("meetings").select("business_id, status, google_event_id, booking_method, ics_sequence").eq("id", id).single(), "meeting");
    if (m.status === "booked" && m.booking_method === "email_invite") {
      // Emailed invite: send the cancellation so it disappears from everyone's calendar.
      const sent = await emailInvite(id, "CANCEL");
      must(await db().from("meetings").update({ status: "cancelled", ics_sequence: sent.sequence }).eq("id", id).select("id").single(), "cancel");
      await logActivity({ businessId: m.business_id, actor: "owner", action: "meeting.cancelled", entityType: "meeting", entityId: id, details: { notified: sent.recipients } });
      revalidatePath("/meetings");
      return `Cancelled and notified ${sent.recipients.join(", ")}`;
    }
    if (m.status === "booked" && m.google_event_id) throw new Error("This meeting is in your connected calendar. Cancel it there so the attendee is notified, then mark it here.");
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
