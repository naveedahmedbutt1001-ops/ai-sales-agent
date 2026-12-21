import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { enqueue, type Job } from "@/lib/jobs/queue";
import type { JobOutcome } from "@/lib/jobs/runner";
import { buildMime, composeBody } from "@/lib/email/mime";
import { sendRaw } from "@/lib/google/gmail";
import { createSignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { getSettings } from "@/lib/settings";
import { logActivity } from "@/lib/activity";
import { ConfigurationRequiredError, RetryableError } from "@/lib/errors";

// ---------------------------------------------------------------------------
// Time-zone helpers (deterministic scheduling; no AI)
// ---------------------------------------------------------------------------

export function localParts(d: Date, tz: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(d).map((p) => [p.type, p.value]),
  );
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday) + 1;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday };
}

/** UTC instant of local midnight for the date containing d in tz. */
export function localMidnightUtc(d: Date, tz: string): Date {
  const { minutes } = localParts(d, tz);
  const approx = new Date(d.getTime() - minutes * 60_000);
  approx.setUTCSeconds(0, 0);
  return approx;
}

const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); };

export type Window = { send_days: number[]; send_window_start: string; send_window_end: string; timezone: string; start_date: string | null; end_date: string | null };

export function inSendWindow(c: Window, now: Date): boolean {
  const lp = localParts(now, c.timezone);
  if (c.start_date && lp.date < c.start_date) return false;
  if (c.end_date && lp.date > c.end_date) return false;
  if (!c.send_days.includes(lp.weekday)) return false;
  return lp.minutes >= toMin(c.send_window_start) && lp.minutes < toMin(c.send_window_end);
}

/** Next instant (searching up to 14 days, 15-minute steps) when the window opens. */
export function nextWindowOpen(c: Window, from: Date): Date {
  for (let t = from.getTime(); t < from.getTime() + 14 * 86400_000; t += 15 * 60_000) {
    if (inSendWindow(c, new Date(t))) return new Date(t);
  }
  return new Date(from.getTime() + 86400_000);
}

// ---------------------------------------------------------------------------
// Scheduler: runs on every cron tick, enqueues due sends within limits
// ---------------------------------------------------------------------------

const MAX_PER_TICK_PER_CAMPAIGN = 2; // spreads sends out across the window

export async function scheduleDueSends(now = new Date()) {
  const settings = await getSettings();
  if (settings.global_emergency_stop) return { scheduled: 0, reason: "global emergency stop" };
  const campaigns = must(await db().from("campaigns").select("*").eq("status", "active"), "active campaigns");
  let scheduled = 0;
  for (const c of campaigns) {
    if (c.end_date && localParts(now, c.timezone).date > c.end_date) {
      await db().from("campaigns").update({ status: "completed", completed_at: now.toISOString(), status_reason: "end date reached" }).eq("id", c.id);
      continue;
    }
    if (!inSendWindow(c, now)) continue;
    if (!c.sender_integration_id) continue;
    const sender = await db().from("integrations").select("status, daily_send_cap").eq("id", c.sender_integration_id).single();
    if (sender.data?.status !== "active") continue;
    const midnight = localMidnightUtc(now, c.timezone);
    const [campSent, senderSent] = await Promise.all([
      db().rpc("campaign_sent_since", { p_campaign_id: c.id, p_since: midnight.toISOString() }),
      db().rpc("sent_count_since", { p_integration_id: c.sender_integration_id, p_since: new Date(now.getTime() - 86400_000).toISOString() }),
    ]);
    const limit = Math.min(c.daily_send_limit, c.approved_daily_send_limit ?? c.daily_send_limit);
    const remaining = Math.min(limit - (campSent.data ?? 0), (sender.data.daily_send_cap ?? 30) - (senderSent.data ?? 0), MAX_PER_TICK_PER_CAMPAIGN);
    if (remaining <= 0) continue;

    const due = await db().from("campaign_leads").select("id, current_step").eq("campaign_id", c.id).eq("status", "active").eq("hold", false)
      .lte("next_send_at", now.toISOString()).order("next_send_at").limit(remaining * 3);
    let forCampaign = 0;
    for (const cl of due.data ?? []) {
      const msg = await db().from("email_messages").select("id").eq("campaign_lead_id", cl.id).eq("kind", "sequence").eq("step_number", cl.current_step + 1).eq("status", "approved").maybeSingle();
      if (!msg.data) {
        // A send that failed permanently stops this lead's sequence visibly instead of "completing" it.
        const failed = await db().from("email_messages").select("error").eq("campaign_lead_id", cl.id).eq("kind", "sequence").eq("step_number", cl.current_step + 1).eq("status", "failed").limit(1).maybeSingle();
        if (failed.data) {
          await db().from("campaign_leads").update({ status: "failed", next_send_at: null, last_error: failed.data.error?.slice(0, 300) ?? "send failed" }).eq("id", cl.id);
          continue;
        }
        // No approved email for the next step: the sequence is finished for this lead.
        const more = await db().from("email_messages").select("id", { count: "exact", head: true }).eq("campaign_lead_id", cl.id).eq("kind", "sequence").gt("step_number", cl.current_step).in("status", ["draft", "approved"]);
        if ((more.count ?? 0) === 0) await db().from("campaign_leads").update({ status: "completed", next_send_at: null }).eq("id", cl.id);
        continue;
      }
      await enqueue({ type: "email.send", businessId: c.business_id, campaignId: c.id, payload: { message_id: msg.data.id }, idempotencyKey: `send:${msg.data.id}`, priority: 10, maxAttempts: 4 });
      scheduled++;
      forCampaign++;
      if (forCampaign >= remaining) break;
    }
    // Campaign completes when no lead is still active.
    const active = await db().from("campaign_leads").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).in("status", ["active", "approved"]);
    if ((active.count ?? 0) === 0) {
      await db().from("campaigns").update({ status: "completed", completed_at: now.toISOString(), status_reason: "all sequences finished" }).eq("id", c.id);
    }
  }
  return { scheduled };
}

// ---------------------------------------------------------------------------
// email.send — every safety rule is re-checked at send time
// ---------------------------------------------------------------------------

export function unsubscribeUrl(businessId: string, email: string) {
  const t = createSignedToken({ b: businessId, e: email.toLowerCase() }, env().ENCRYPTION_KEY, 60 * 60 * 24 * 365 * 2);
  return `${env().APP_URL.replace(/\/$/, "")}/api/unsubscribe?t=${encodeURIComponent(t)}`;
}

export async function sendEmail(job: Job): Promise<JobOutcome> {
  const settings = await getSettings();
  const m = must(await db().from("email_messages").select("*").eq("id", String(job.payload.message_id)).single(), "message");
  if (m.status === "sent") return { kind: "done", result: { already: "sent" } };
  if (m.status !== "approved") return { kind: "done", result: { skipped: `status ${m.status}` } };
  if (settings.global_emergency_stop) return { kind: "done", result: { skipped: "global emergency stop" } };

  const cancel = async (reason: string) => {
    await db().from("email_messages").update({ status: "cancelled", error: reason }).eq("id", m.id).eq("status", "approved");
    return { kind: "done" as const, result: { cancelled: reason } };
  };

  const suppressed = await db().rpc("is_suppressed", { p_business_id: m.business_id, p_email: m.to_email });
  if (suppressed.data === true) return cancel("recipient is suppressed");

  const b = must(await db().from("businesses").select("*").eq("id", m.business_id).single(), "business");
  if (b.status !== "active") return cancel("business archived");

  let integrationId: string | null = m.integration_id;
  let threadGmailId: string | null = null;
  let inReplyTo: string | null = null;
  let subject = m.subject ?? "";
  let campaign: Record<string, unknown> | null = null;

  if (m.kind === "sequence") {
    campaign = must(await db().from("campaigns").select("*").eq("id", m.campaign_id).single(), "campaign");
    if (campaign.status !== "active") return { kind: "done", result: { skipped: `campaign ${campaign.status}` } };
    const cl = must(await db().from("campaign_leads").select("*").eq("id", m.campaign_lead_id).single(), "campaign lead");
    if (cl.status !== "active") return cancel(`sequence ${cl.status}${cl.stop_reason ? `: ${cl.stop_reason}` : ""}`);
    if (cl.hold) return { kind: "defer", until: new Date(Date.now() + 15 * 60_000), note: "waiting for reply classification" };
    if (m.step_number !== cl.current_step + 1) return { kind: "done", result: { skipped: "out of order" } };
    const w = campaign as unknown as Window;
    if (!inSendWindow(w, new Date())) return { kind: "defer", until: nextWindowOpen(w, new Date()), note: "outside sending window" };
    integrationId = campaign.sender_integration_id as string;
    const cap = Math.min(Number(campaign.daily_send_limit), Number(campaign.approved_daily_send_limit ?? campaign.daily_send_limit));
    const sentToday = await db().rpc("campaign_sent_since", { p_campaign_id: campaign.id, p_since: localMidnightUtc(new Date(), String(campaign.timezone)).toISOString() });
    if ((sentToday.data ?? 0) >= cap) return { kind: "defer", until: new Date(localMidnightUtc(new Date(), String(campaign.timezone)).getTime() + 86400_000 + 60_000), note: "campaign daily limit reached" };
    const contact = cl.contact_id ? (await db().from("contacts").select("verification_status").eq("id", cl.contact_id).single()).data : null;
    if (contact && ["invalid", "syntax_invalid", "no_mx"].includes(contact.verification_status)) return cancel(`email failed verification (${contact.verification_status})`);
    if (m.step_number > 1) {
      const first = await db().from("email_messages").select("subject, rfc822_message_id, thread_id").eq("campaign_lead_id", cl.id).eq("kind", "sequence").eq("status", "sent").order("step_number", { ascending: false }).limit(1).maybeSingle();
      const firstSubj = await db().from("email_messages").select("subject").eq("campaign_lead_id", cl.id).eq("kind", "sequence").eq("step_number", 1).eq("status", "sent").maybeSingle();
      if (first.data?.thread_id) {
        const t = await db().from("email_threads").select("gmail_thread_id").eq("id", first.data.thread_id).single();
        threadGmailId = t.data?.gmail_thread_id ?? null;
      }
      inReplyTo = first.data?.rfc822_message_id ?? null;
      if (firstSubj.data?.subject) subject = `Re: ${firstSubj.data.subject.replace(/^re:\s*/i, "")}`;
    }
  } else if (m.kind === "reply" && m.thread_id) {
    const t = await db().from("email_threads").select("gmail_thread_id, integration_id").eq("id", m.thread_id).single();
    threadGmailId = t.data?.gmail_thread_id ?? null;
    integrationId = integrationId ?? t.data?.integration_id ?? null;
    inReplyTo = m.in_reply_to;
  }

  if (!integrationId) return cancel("no sender identity");
  const sender = must(await db().from("integrations").select("id, status, account_email, daily_send_cap").eq("id", integrationId).single(), "sender");
  if (sender.status !== "active") return { kind: "defer", until: new Date(Date.now() + 3600_000), note: `sender ${sender.status}` };
  const sent24 = await db().rpc("sent_count_since", { p_integration_id: integrationId, p_since: new Date(Date.now() - 86400_000).toISOString() });
  if ((sent24.data ?? 0) >= (sender.daily_send_cap ?? 30)) return { kind: "defer", until: new Date(Date.now() + 3600_000), note: "sender daily cap reached" };

  // Atomic approved -> sending transition prevents double-sends across workers.
  const locked = await db().rpc("lock_message_for_send", { p_message_id: m.id });
  if (!locked.data || !(locked.data as { id?: string }).id) return { kind: "done", result: { skipped: "already locked" } };

  const unsub = unsubscribeUrl(m.business_id, m.to_email);
  const text = composeBody({
    body: m.body_text ?? "",
    signature: b.sender_signature,
    senderName: b.sender_name,
    businessName: b.name,
    postalAddress: b.postal_address,
    unsubscribeUrl: m.kind === "sequence" ? unsub : null,
  });
  const { raw, messageId } = buildMime({
    from: sender.account_email as string,
    fromName: b.sender_name ?? b.name,
    to: m.to_email,
    subject,
    text,
    inReplyTo,
    references: inReplyTo,
    listUnsubscribeUrl: m.kind === "sequence" ? unsub : null,
    listUnsubscribeMailto: m.kind === "sequence" ? `mailto:${sender.account_email}?subject=unsubscribe` : null,
  });

  let sent: { id: string; threadId: string };
  try {
    sent = await sendRaw(integrationId, raw, threadGmailId);
  } catch (e) {
    if (e instanceof RetryableError || e instanceof ConfigurationRequiredError) {
      // Google did not accept it (temporary error or broken sign-in): safe to send later.
      await db().from("email_messages").update({ status: "approved", error: e.message }).eq("id", m.id);
      throw e;
    }
    // Unknown outcome or permanent rejection: never auto-retry (avoids duplicate sends).
    await db().from("email_messages").update({ status: "failed", error: e instanceof Error ? e.message : String(e) }).eq("id", m.id);
    if (m.campaign_lead_id) await db().from("campaign_leads").update({ last_error: e instanceof Error ? e.message.slice(0, 300) : "send failed" }).eq("id", m.campaign_lead_id);
    throw e;
  }

  // Record the thread so replies can be matched.
  const thread = await db().from("email_threads").upsert({
    business_id: m.business_id, campaign_id: m.campaign_id, campaign_lead_id: m.campaign_lead_id, integration_id: integrationId,
    gmail_thread_id: sent.threadId, subject, contact_email: m.to_email, last_message_at: new Date().toISOString(),
  }, { onConflict: "integration_id,gmail_thread_id" }).select("id").single();
  await db().from("email_messages").update({
    status: "sent", sent_at: new Date().toISOString(), gmail_message_id: sent.id, rfc822_message_id: messageId,
    integration_id: integrationId, thread_id: thread.data?.id ?? null, subject, from_email: sender.account_email, error: null,
  }).eq("id", m.id);

  if (m.kind === "sequence" && m.campaign_lead_id) {
    const next = await db().from("email_sequence_steps").select("delay_days, email_sequences!inner(campaign_id)").eq("email_sequences.campaign_id", m.campaign_id).eq("step_number", m.step_number + 1).maybeSingle();
    const autoFollow = await db().from("campaign_settings").select("auto_send_followups").eq("campaign_id", m.campaign_id).maybeSingle();
    const hasNext = Boolean(next.data) && autoFollow.data?.auto_send_followups !== false;
    await db().from("campaign_leads").update({
      current_step: m.step_number,
      next_send_at: hasNext ? new Date(Date.now() + (next.data!.delay_days as number) * 86400_000).toISOString() : null,
      status: hasNext ? "active" : "completed",
    }).eq("id", m.campaign_lead_id);
    const cl = await db().from("campaign_leads").select("lead_id").eq("id", m.campaign_lead_id).single();
    if (cl.data) await db().from("leads").update({ status: "contacted" }).eq("id", cl.data.lead_id).in("status", ["new", "qualified", "in_campaign"]);
  }
  if (m.kind === "reply") {
    await db().from("inbox_replies").update({ status: "responded" }).eq("thread_id", m.thread_id).in("status", ["awaiting_approval", "classified", "new"]);
  }
  await logActivity({ businessId: m.business_id, actor: "system", action: "email.sent", entityType: "email_message", entityId: m.id, details: { to: m.to_email, kind: m.kind, step: m.step_number } });
  return { kind: "done", result: { gmail_id: sent.id } };
}
