"use server";
import { act, type ActionResult } from "@/lib/action";
import { normalizeAvailability } from "@/lib/availability";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { getSettings } from "@/lib/settings";
import { fnum, fstr } from "@/lib/form";
import { REPLY_CATEGORIES } from "@/lib/ai/schemas";
import { zonedToUtc } from "@/lib/utils";
import { SENDER_PROVIDERS } from "@/lib/senders";

/** Owner approves an AI-drafted (or hand-edited) reply; it is sent by the background worker. */
export async function approveAndSendReplyAction(messageId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    if ((await getSettings()).global_emergency_stop) throw new Error("Global emergency stop is on (Settings).");
    const subject = fstr(fd, "subject");
    const body = fstr(fd, "body");
    if (!subject || !body) throw new Error("Subject and body are required");
    const m = must(await db().from("email_messages").select("id, business_id, kind, status, integration_id, thread_id, to_email").eq("id", messageId).single(), "reply");
    if (m.kind !== "reply" || m.status !== "draft") throw new Error(`This reply is ${m.status}`);
    const integ = m.integration_id ? (await db().from("integrations").select("status").eq("id", m.integration_id).single()).data : null;
    if (integ && integ.status !== "active") throw new Error("The mailbox this thread belongs to is not active");
    const sup = await db().rpc("is_suppressed", { p_business_id: m.business_id, p_email: m.to_email });
    if (sup.data === true) throw new Error("This address is on the suppression list");
    must(await db().from("email_messages").update({ subject, body_text: body, status: "approved", approved_at: new Date().toISOString() }).eq("id", messageId).eq("status", "draft").select("id").single(), "approve reply");
    await enqueue({ type: "email.send", businessId: m.business_id, payload: { message_id: messageId }, idempotencyKey: `send:${messageId}`, priority: 10, maxAttempts: 4 });
    await logActivity({ businessId: m.business_id, actor: "owner", action: "reply.approved", entityType: "email_message", entityId: messageId, details: { to: m.to_email } });
    revalidatePath("/inbox");
    return "Reply approved — sending within a minute";
  });
}

export async function saveReplyDraftAction(messageId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("email_messages").update({ subject: fstr(fd, "subject"), body_text: fstr(fd, "body"), ai_generated: false }).eq("id", messageId).eq("status", "draft").select("id").single(), "save draft");
    return "Draft saved";
  });
}

export async function discardReplyDraftAction(messageId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("email_messages").update({ status: "cancelled", error: "discarded by owner" }).eq("id", messageId).eq("status", "draft").select("id").single(), "discard");
    return "Draft discarded";
  });
}

/** Manual classification; database rules stop/suppress exactly as for automatic ones. */
export async function reclassifyAction(replyId: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const category = fstr(fd, "category");
    if (!category || !(REPLY_CATEGORIES as readonly string[]).includes(category)) throw new Error("Choose a category");
    const r = must(await db().from("inbox_replies").select("business_id").eq("id", replyId).single(), "reply");
    must(await db().from("reply_classifications").insert({ business_id: r.business_id, reply_id: replyId, category, confidence: 1, method: "manual", explanation: "Set by owner" }).select("id").single(), "classify");
    await db().from("inbox_replies").update({ status: "classified" }).eq("id", replyId).in("status", ["new", "classified"]);
    await logActivity({ businessId: r.business_id, actor: "owner", action: "reply.reclassified", entityType: "inbox_reply", entityId: replyId, details: { category } });
    return `Marked as ${category.replace(/_/g, " ")}`;
  });
}

export async function redraftAction(replyId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const r = must(await db().from("inbox_replies").select("business_id").eq("id", replyId).single(), "reply");
    await enqueue({ type: "reply.classify", businessId: r.business_id, payload: { reply_id: replyId, force: true }, idempotencyKey: `classify:${replyId}:${Date.now()}`, priority: 8 });
    return "Re-analysing and drafting a new suggestion";
  });
}

export async function archiveReplyAction(replyId: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    must(await db().from("inbox_replies").update({ status: "archived" }).eq("id", replyId).select("id").single(), "archive");
    return "Archived";
  });
}

export async function syncInboxNowAction(): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const ints = (await db().from("integrations").select("id, business_id").in("provider", [...SENDER_PROVIDERS]).eq("status", "active")).data ?? [];
    if (!ints.length) throw new Error("No active sender mailbox connected");
    for (const i of ints) await enqueue({ type: "inbox.sync", businessId: i.business_id, payload: { integration_id: i.id }, idempotencyKey: `sync:${i.id}:${Math.floor(Date.now() / 60_000)}`, priority: 9 });
    return `Inbox sync queued for ${ints.length} mailbox(es)`;
  });
}

/** Proposes a meeting (not booked until approved on the Meetings page). */
export async function proposeMeetingAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const businessId = fstr(fd, "business_id");
    if (!businessId) throw new Error("Business is required");
    const b = must(await db().from("businesses").select("timezone, calendar_integration_id, name, availability").eq("id", businessId).single(), "business");
    const start = fstr(fd, "start");
    const attendee = fstr(fd, "attendee_email");
    if (!start || !attendee) throw new Error("Start time and attendee email are required");
    const tz = fstr(fd, "timezone") ?? b.timezone;
    const startAt = /Z$|[+-]\d{2}:\d{2}$/.test(start) ? new Date(start) : zonedToUtc(start, tz);
    if (Number.isNaN(startAt.getTime()) || startAt.getTime() < Date.now()) throw new Error("Choose a time in the future");
    const dur = Math.max(10, Math.min(240, fnum(fd, "duration", normalizeAvailability(b.availability).duration)));
    const m = must(await db().from("meetings").insert({
      business_id: businessId, lead_id: fstr(fd, "lead_id"), campaign_id: fstr(fd, "campaign_id"), reply_id: fstr(fd, "reply_id"),
      title: fstr(fd, "title") ?? `${b.name} intro call`, description: fstr(fd, "description"),
      start_at: startAt.toISOString(), end_at: new Date(startAt.getTime() + dur * 60_000).toISOString(), timezone: tz,
      attendee_email: attendee.toLowerCase(), status: "proposed", calendar_integration_id: b.calendar_integration_id,
    }).select("id").single(), "propose meeting");
    await logActivity({ businessId, actor: "owner", action: "meeting.proposed", entityType: "meeting", entityId: m.id });
    revalidatePath("/meetings");
    return "Meeting proposed. Approve it on the Meetings page to send the invite.";
  });
}
