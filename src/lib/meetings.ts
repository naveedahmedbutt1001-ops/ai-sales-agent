import "server-only";
import { randomUUID } from "node:crypto";
import { db, must } from "@/lib/supabase/admin";
import { freeBusy, suggestSlots } from "@/lib/calendar";
import { availableSlots, normalizeAvailability } from "@/lib/availability";
import { buildIcs } from "@/lib/email/ics";
import { buildInviteMime } from "@/lib/email/mime";
import { sendViaMailbox } from "@/lib/email/mailbox";
import { sendRaw } from "@/lib/google/gmail";
import { getSettings } from "@/lib/settings";

type Biz = { id: string; name: string; timezone: string; booking_mode: string; availability: unknown; calendar_integration_id: string | null; default_sender_integration_id: string | null; meeting_invitees: string[] | null; sender_name: string | null };

/** This business's meetings that already hold a time (booked, or approved and being sent). */
async function takenTimes(businessId: string, from: Date, to: Date) {
  const r = await db().from("meetings").select("start_at, end_at, status, approved_at").eq("business_id", businessId).neq("status", "cancelled").lt("start_at", to.toISOString()).gt("end_at", from.toISOString());
  return (r.data ?? []).filter((m) => m.status === "booked" || m.approved_at).map((m) => ({ start: m.start_at as string, end: m.end_at as string }));
}

/** Free slots for a business: its own available hours (default), or its connected calendar. */
export async function slotsForBusiness(businessId: string, max = 8): Promise<{ slots: { start: Date; end: Date }[]; note: string | null; timeZone: string; mode: string }> {
  const b = must(await db().from("businesses").select("id, timezone, booking_mode, availability, calendar_integration_id").eq("id", businessId).single(), "business") as Biz;
  const now = new Date();
  const a = normalizeAvailability(b.availability);
  const horizon = new Date(now.getTime() + a.horizon_days * 86400_000);
  const taken = await takenTimes(businessId, now, horizon);
  if (b.booking_mode === "calendar") {
    if (!b.calendar_integration_id) return { slots: [], note: "This business is set to use a connected calendar, but none is chosen. Pick one on the business's Profile, or switch it to available hours.", timeZone: b.timezone, mode: b.booking_mode };
    const busy = await freeBusy(b.calendar_integration_id, now, horizon, b.timezone);
    return { slots: suggestSlots({ busy: [...busy, ...taken], from: now, days: a.horizon_days, timeZone: b.timezone, durationMinutes: a.duration, max }), note: null, timeZone: b.timezone, mode: b.booking_mode };
  }
  return { slots: availableSlots({ availability: a, timeZone: b.timezone, from: now, taken, max }), note: null, timeZone: b.timezone, mode: b.booking_mode };
}

/** The mailbox that sends invites: the one chosen in Settings for all businesses, else the business's own sender. */
export async function inviteSenderFor(businessSender: string | null) {
  return (await getSettings()).invite_sender_integration_id ?? businessSender;
}

/** Who gets the invite: the lead, the business's own people, and you. */
export async function inviteRecipients(businessId: string, attendee: string) {
  const b = must(await db().from("businesses").select("meeting_invitees").eq("id", businessId).single(), "business");
  const owner = (await getSettings()).meeting_owner_email;
  const cc = [...new Set([...(b.meeting_invitees as string[] ?? []), ...(owner ? [owner] : [])].map((e) => e.toLowerCase()))].filter((e) => e !== attendee.toLowerCase());
  return { to: attendee.toLowerCase(), cc };
}

/** Sends the invite (or cancellation) from the business's approved sender mailbox. */
export async function emailInvite(meetingId: string, method: "REQUEST" | "CANCEL") {
  const m = must(await db().from("meetings").select("*").eq("id", meetingId).single(), "meeting");
  const b = must(await db().from("businesses").select("id, name, sender_name, default_sender_integration_id").eq("id", m.business_id).single(), "business") as Biz;
  const senderId = (m.sender_integration_id as string | null) ?? (await inviteSenderFor(b.default_sender_integration_id));
  if (!senderId) throw new Error("Choose the mailbox that sends meeting invites in Settings, so the invite can be emailed.");
  const sender = must(await db().from("integrations").select("id, provider, status, account_email").eq("id", senderId).single(), "sender");
  if (sender.status !== "active") throw new Error(`The sending mailbox ${sender.account_email} is not active.`);
  const { to, cc } = await inviteRecipients(m.business_id, m.attendee_email);
  const uid = (m.ics_uid as string | null) ?? `${randomUUID()}@${String(sender.account_email).split("@")[1]}`;
  const sequence = method === "CANCEL" ? Number(m.ics_sequence ?? 0) + 1 : Number(m.ics_sequence ?? 0);
  const start = new Date(m.start_at), end = new Date(m.end_at);
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: m.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(start);
  const ics = buildIcs({ method, uid, sequence, start, end, summary: m.title, description: m.description, organizer: { email: sender.account_email, name: b.sender_name ?? b.name }, attendees: [to, ...cc] });
  const text = method === "REQUEST"
    ? `${m.title}\n${when} (${m.timezone}), ${Math.round((end.getTime() - start.getTime()) / 60000)} minutes.\n\n${m.description ?? ""}\n\nThe calendar invitation is attached. Please accept it to add it to your calendar.`.trim()
    : `${m.title} on ${when} (${m.timezone}) has been cancelled.`;
  const subject = method === "REQUEST" ? `Invitation: ${m.title} — ${when}` : `Cancelled: ${m.title} — ${when}`;
  const { raw, messageId } = buildInviteMime({ from: sender.account_email, fromName: b.sender_name ?? b.name, to, cc, subject, text, ics, method });
  if (sender.provider === "mailbox") await sendViaMailbox(sender.id, raw, { from: sender.account_email, to: [to, ...cc].join(",") }, messageId, null);
  else await sendRaw(sender.id, raw, null);
  return { uid, sequence, messageId, senderId: sender.id, recipients: [to, ...cc] };
}
