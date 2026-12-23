import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { enqueue, type Job } from "@/lib/jobs/queue";
import type { JobOutcome } from "@/lib/jobs/runner";
import { bodyText, getMessage, getProfile, header, listHistory, listRecent, parseAddress, stripQuoted, type GmailMessage } from "@/lib/google/gmail";
import { runStructured } from "@/lib/ai/claude";
import { REPLY_CLASSIFIER_SYSTEM, REPLY_DRAFTER_SYSTEM } from "@/lib/ai/prompts";
import { ReplyClassificationSchema, ReplyDraftSchema, type ReplyCategory } from "@/lib/ai/schemas";
import { businessProfileText } from "@/lib/jobs/handlers/business";
import { freeBusy, suggestSlots } from "@/lib/google/calendar";
import { logActivity } from "@/lib/activity";
import { fetchNewMail, type InboundMail } from "@/lib/email/mailbox";

// ---------------------------------------------------------------------------
// inbox.sync — Gmail history API, with a bounded re-scan as fallback
// ---------------------------------------------------------------------------

export async function syncInbox(job: Job): Promise<JobOutcome> {
  const integrationId = String(job.payload.integration_id);
  const integ = must(await db().from("integrations").select("*").eq("id", integrationId).single(), "integration");
  if (!["gmail", "mailbox"].includes(integ.provider) || !["active", "pending_approval"].includes(integ.status)) return { kind: "done", result: { skipped: integ.status } };
  if (integ.provider === "mailbox") return syncMailbox(integrationId, integ.account_email as string);
  const state = (integ.sync_state ?? {}) as { history_id?: string };
  let ids: string[] = [];
  let newHistoryId: string | null = null;

  if (!state.history_id) {
    const profile = await getProfile(integrationId);
    newHistoryId = profile.historyId;
    const recent = await listRecent(integrationId, "in:inbox newer_than:3d", 100);
    ids = (recent.messages ?? []).map((m) => m.id);
  } else {
    try {
      let token: string | undefined;
      let pages = 0;
      do {
        const h = await listHistory(integrationId, state.history_id, token);
        for (const rec of h.history ?? []) for (const a of rec.messagesAdded ?? []) {
          if (!(a.message.labelIds ?? []).includes("SENT")) ids.push(a.message.id);
        }
        newHistoryId = h.historyId;
        token = h.nextPageToken;
        pages++;
      } while (token && pages < 10);
    } catch (e) {
      // History expired (404): re-scan the last 3 days; duplicates are ignored by unique gmail ids.
      if (e instanceof Error && /404/.test(e.message)) {
        const profile = await getProfile(integrationId);
        newHistoryId = profile.historyId;
        ids = ((await listRecent(integrationId, "in:inbox newer_than:3d", 100)).messages ?? []).map((m) => m.id);
      } else throw e;
    }
  }

  let stored = 0;
  for (const id of [...new Set(ids)].slice(0, 200)) {
    const exists = await db().from("email_messages").select("id").eq("integration_id", integrationId).eq("gmail_message_id", id).maybeSingle();
    if (exists.data) continue;
    const msg = await getMessage(integrationId, id);
    if ((msg.labelIds ?? []).includes("SENT")) continue;
    if (await storeInbound(integrationId, integ.account_email as string, gmailToInbound(msg))) stored++;
  }
  await db().from("integrations").update({
    sync_state: { ...state, history_id: newHistoryId ?? state.history_id }, last_sync_at: new Date().toISOString(), last_error: null,
  }).eq("id", integrationId);
  return { kind: "done", result: { checked: ids.length, stored } };
}

/** IMAP: read new INBOX mail since the last seen UID. */
async function syncMailbox(integrationId: string, ownEmail: string): Promise<JobOutcome> {
  const { messages, nextState } = await fetchNewMail(integrationId);
  let stored = 0;
  for (const m of messages) {
    const exists = await db().from("email_messages").select("id").eq("integration_id", integrationId).eq("gmail_message_id", m.id).maybeSingle();
    if (exists.data) continue;
    if (await storeInbound(integrationId, ownEmail, m)) stored++;
  }
  await db().from("integrations").update({ sync_state: nextState, last_sync_at: new Date().toISOString(), last_error: null }).eq("id", integrationId);
  return { kind: "done", result: { checked: messages.length, stored } };
}

export function gmailToInbound(msg: GmailMessage): InboundMail {
  const { text, deliveryStatus } = bodyText(msg);
  const refs = [header(msg, "In-Reply-To"), header(msg, "References")].filter(Boolean).flatMap((v) => v!.match(/<[^>]+>/g) ?? []);
  return {
    id: msg.id, threadKey: msg.threadId, references: [...new Set(refs)], messageId: header(msg, "Message-ID"),
    from: parseAddress(header(msg, "From")), subject: header(msg, "Subject"), text, snippet: (msg.snippet ?? stripQuoted(text)).slice(0, 300),
    deliveryStatus, failedRecipients: header(msg, "X-Failed-Recipients"), autoSubmitted: header(msg, "Auto-Submitted"), precedence: header(msg, "Precedence"),
    receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : new Date().toISOString(),
  };
}

export function failedRecipient(m: Pick<InboundMail, "failedRecipients" | "deliveryStatus" | "text">): string | null {
  if (m.failedRecipients) return m.failedRecipients.split(",")[0].trim().toLowerCase();
  const x = (m.deliveryStatus ?? "").match(/Final-Recipient:\s*rfc822;\s*([^\s]+)/i) ?? m.text.match(/(?:to|delivered to|recipient)[^@\n]{0,40}?([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
  return x ? x[1].toLowerCase().replace(/[<>]/g, "") : null;
}

/** Stores only messages that belong to our outreach threads (or bounces of them). Personal mail is ignored. */
async function storeInbound(integrationId: string, ownEmail: string, msg: InboundMail): Promise<boolean> {
  const from = msg.from;
  if (from.email === ownEmail.toLowerCase()) return false;
  const text = msg.text;
  let thread = msg.threadKey
    ? (await db().from("email_threads").select("*").eq("integration_id", integrationId).eq("gmail_thread_id", msg.threadKey).maybeSingle()).data
    : null;
  // Mailboxes without provider threads: match the Message-IDs this email replies to.
  if (!thread && msg.references.length) {
    const ours = await db().from("email_messages").select("thread_id").eq("integration_id", integrationId).in("rfc822_message_id", msg.references.slice(-50)).not("thread_id", "is", null).limit(1).maybeSingle();
    if (ours.data?.thread_id) thread = (await db().from("email_threads").select("*").eq("id", ours.data.thread_id).single()).data;
  }

  const isBounce = /^(mailer-daemon|postmaster)@/i.test(from.email ?? "") || /(delivery status notification|undeliverable|mail delivery (failed|subsystem)|returned mail)/i.test(msg.subject ?? "");
  if (!thread && isBounce) {
    const rcpt = failedRecipient(msg);
    if (rcpt) {
      const out = await db().from("email_messages").select("thread_id").eq("integration_id", integrationId).eq("direction", "outbound").eq("to_email", rcpt).eq("status", "sent").order("sent_at", { ascending: false }).limit(1).maybeSingle();
      if (out.data?.thread_id) thread = (await db().from("email_threads").select("*").eq("id", out.data.thread_id).single()).data;
    }
  }
  if (!thread) return false;

  const receivedAt = msg.receivedAt;
  const ins = await db().from("email_messages").insert({
    business_id: thread.business_id, campaign_id: thread.campaign_id, campaign_lead_id: thread.campaign_lead_id, thread_id: thread.id,
    integration_id: integrationId, direction: "inbound", kind: "inbound", subject: msg.subject, body_text: text.slice(0, 50_000),
    from_email: from.email, to_email: ownEmail, status: "received", received_at: receivedAt, gmail_message_id: msg.id,
    rfc822_message_id: msg.messageId,
  }).select("id").single();
  if (ins.error) {
    if (ins.error.code === "23505") return false;
    throw new Error(ins.error.message);
  }
  await db().from("email_threads").update({ last_message_at: receivedAt }).eq("id", thread.id);
  const reply = must(await db().from("inbox_replies").insert({
    business_id: thread.business_id, thread_id: thread.id, message_id: ins.data.id, campaign_lead_id: thread.campaign_lead_id,
    from_email: from.email, subject: msg.subject, snippet: (msg.snippet || stripQuoted(text)).slice(0, 300), received_at: receivedAt,
  }).select("id").single(), "inbox reply");
  await enqueue({ type: "reply.classify", businessId: thread.business_id, payload: { reply_id: reply.id, auto_submitted: msg.autoSubmitted, precedence: msg.precedence }, idempotencyKey: `classify:${reply.id}`, priority: 8 });
  return true;
}

// ---------------------------------------------------------------------------
// reply.classify — deterministic rules first, Claude only when needed
// ---------------------------------------------------------------------------

export function ruleClassify(input: { from: string | null; subject: string | null; text: string; autoSubmitted?: string | null; precedence?: string | null }):
  { category: ReplyCategory; confidence: number; explanation: string } | null {
  const subject = input.subject ?? "";
  const body = stripQuoted(input.text).slice(0, 2000);
  if (/^(mailer-daemon|postmaster)@/i.test(input.from ?? "") || /(delivery status notification \(failure\)|undeliverable|mail delivery failed|returned to sender|address not found)/i.test(subject)) {
    return { category: "bounce", confidence: 0.99, explanation: "Delivery failure notice from the mail system." };
  }
  if (/(out of (the )?office|automatic reply|auto[- ]?reply|autoreply|away from (the )?office|on (annual )?leave|on holiday|on vacation)/i.test(subject) ||
      (input.autoSubmitted && /auto-replied/i.test(input.autoSubmitted) && /(out of|away|leave|holiday|vacation|return)/i.test(body))) {
    return { category: "out_of_office", confidence: 0.92, explanation: "Automatic out-of-office reply." };
  }
  const short = body.length < 400;
  if (short && /\b(unsubscribe|remove me|take me off|stop (emailing|contacting|sending)|do not (email|contact)|don't (email|contact)|opt[ -]?out)\b/i.test(body)) {
    return { category: "unsubscribe", confidence: 0.95, explanation: "Explicit request to stop receiving emails." };
  }
  if (input.autoSubmitted && /auto-(generated|replied)/i.test(input.autoSubmitted)) {
    return { category: "automatic_response", confidence: 0.85, explanation: "Message marked Auto-Submitted by the sender's system." };
  }
  return null;
}

const NEEDS_DRAFT: ReplyCategory[] = ["interested", "pricing_request", "more_information", "meeting_requested", "referral", "wrong_person", "other"];

export async function classifyReply(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const reply = must(await db().from("inbox_replies").select("*").eq("id", String(job.payload.reply_id)).eq("business_id", businessId).single(), "reply");
  const already = await db().from("reply_classifications").select("id").eq("reply_id", reply.id).limit(1).maybeSingle();
  if (already.data && !job.payload.force) return { kind: "done", result: { skipped: "already classified" } };
  const msg = must(await db().from("email_messages").select("*").eq("id", reply.message_id).single(), "message");
  const history = reply.thread_id
    ? must(await db().from("email_messages").select("direction, subject, body_text, sent_at, received_at").eq("thread_id", reply.thread_id).in("status", ["sent", "received"]).order("created_at"), "thread")
    : [];

  let result: { category: ReplyCategory; confidence: number; explanation: string; recommended_action?: string; method: "rule" | "ai"; runId?: string; times?: string[]; referral?: string | null } | null = null;
  const rule = ruleClassify({ from: reply.from_email, subject: msg.subject, text: msg.body_text ?? "", autoSubmitted: job.payload.auto_submitted as string | null, precedence: job.payload.precedence as string | null });
  if (rule) result = { ...rule, method: "rule", recommended_action: rule.category === "out_of_office" ? "Sequence resumes automatically." : "Sequence stopped." };
  if (!result) {
    const transcript = history.map((h) => `--- ${h.direction === "outbound" ? "WE SENT" : "THEY REPLIED"} (${h.sent_at ?? h.received_at}) ---\nSubject: ${h.subject}\n${stripQuoted(h.body_text ?? "").slice(0, 3000)}`).join("\n\n");
    const { output, runId } = await runStructured({
      agent: "reply_classifier",
      businessId,
      jobId: job.id,
      system: REPLY_CLASSIFIER_SYSTEM,
      user: `<thread>\n${transcript}\n</thread>\n\nClassify the latest message from ${reply.from_email}.`,
      schema: ReplyClassificationSchema,
      maxTokens: 1500,
      summary: `Classify reply from ${reply.from_email}`,
    });
    result = { category: output.category, confidence: Math.max(0, Math.min(1, output.confidence)), explanation: output.explanation, recommended_action: output.recommended_action, method: "ai", runId, times: output.proposed_meeting_times, referral: output.referral_contact };
  }

  // Insert triggers the deterministic stop/suppress rules in the database.
  const cls = must(await db().from("reply_classifications").insert({
    business_id: businessId, reply_id: reply.id, category: result.category, confidence: result.confidence, explanation: result.explanation,
    method: result.method, recommended_action: result.recommended_action ?? null, agent_run_id: result.runId ?? null,
  }).select("id").single(), "save classification");

  let draftId: string | null = null;
  if (NEEDS_DRAFT.includes(result.category)) {
    draftId = await draftReply(job, businessId, reply, msg, history, result.category, result.times ?? []);
    await db().from("reply_classifications").update({ draft_message_id: draftId }).eq("id", cls.id);
  }
  await db().from("inbox_replies").update({ status: draftId ? "awaiting_approval" : "classified" }).eq("id", reply.id);
  await logActivity({ businessId, actor: result.method === "ai" ? "ai" : "system", action: "reply.classified", entityType: "inbox_reply", entityId: reply.id, details: { category: result.category, method: result.method } });
  return { kind: "done", result: { category: result.category, method: result.method, draft: Boolean(draftId) } };
}

async function draftReply(
  job: Job, businessId: string,
  reply: { id: string; thread_id: string | null; from_email: string | null },
  msg: { subject: string | null; rfc822_message_id: string | null; integration_id: string | null; campaign_id: string | null; campaign_lead_id: string | null },
  history: { direction: string; subject: string | null; body_text: string | null }[],
  category: ReplyCategory, proposedTimes: string[],
): Promise<string | null> {
  const b = must(await db().from("businesses").select("*").eq("id", businessId).single(), "business");
  const knowledge = (await db().from("business_knowledge").select("kind, title, content").eq("business_id", businessId).limit(25)).data ?? [];
  let slotsText = "No calendar connected.";
  if (category === "meeting_requested" || category === "interested") {
    if (b.calendar_integration_id) {
      try {
        const now = new Date();
        const busy = await freeBusy(b.calendar_integration_id, now, new Date(now.getTime() + 7 * 86400_000), b.timezone);
        const slots = suggestSlots({ busy, from: now, days: 7, timeZone: b.timezone, durationMinutes: 30, max: 4 });
        slotsText = slots.length
          ? slots.map((s) => new Intl.DateTimeFormat("en-GB", { timeZone: b.timezone, weekday: "long", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(s.start) + ` (${b.timezone})`).join("\n")
          : "No free slots in the next 7 days.";
      } catch (e) {
        slotsText = `Calendar unavailable: ${e instanceof Error ? e.message.slice(0, 100) : ""}`;
      }
    }
  }
  const transcript = history.map((h) => `--- ${h.direction === "outbound" ? "WE SENT" : "THEY REPLIED"} ---\nSubject: ${h.subject}\n${stripQuoted(h.body_text ?? "").slice(0, 3000)}`).join("\n\n");
  const { output, runId } = await runStructured({
    agent: "reply_drafter",
    businessId,
    jobId: job.id,
    system: REPLY_DRAFTER_SYSTEM,
    user: `${businessProfileText(b)}\nBooking link: ${b.booking_link ?? "none"}\n<knowledge_base>\n${knowledge.map((k) => `- [${k.kind}] ${k.title}: ${k.content}`).join("\n")}\n</knowledge_base>\n<available_slots>\n${slotsText}\n</available_slots>\n${proposedTimes.length ? `<times_they_proposed>${proposedTimes.join("; ")}</times_they_proposed>\n` : ""}<thread>\n${transcript}\n</thread>\n\nThe latest reply was classified as: ${category}. Draft our response.`,
    schema: ReplyDraftSchema,
    maxTokens: 2000,
    summary: `Draft reply to ${reply.from_email}`,
  });
  const subj = msg.subject ? (/^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`) : output.subject;
  const ins = await db().from("email_messages").insert({
    business_id: businessId, campaign_id: msg.campaign_id, campaign_lead_id: msg.campaign_lead_id, thread_id: reply.thread_id,
    integration_id: msg.integration_id, direction: "outbound", kind: "reply", subject: subj, body_text: output.body, to_email: reply.from_email,
    status: "draft", personalization_rationale: output.rationale, ai_generated: true, agent_run_id: runId, in_reply_to: msg.rfc822_message_id,
  }).select("id").single();
  return ins.data?.id ?? null;
}
