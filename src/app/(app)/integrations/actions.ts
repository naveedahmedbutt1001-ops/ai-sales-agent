"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";
import { saveProviderKey, setProviderCap, setProviderEnabled } from "@/lib/providers/registry";
import { getProfile } from "@/lib/google/gmail";
import { encryptPassword, HOSTINGER_DEFAULTS, verifyMailbox, type MailboxConfig } from "@/lib/email/mailbox";
import { decrypt } from "@/lib/crypto";
import { checkDomain } from "@/lib/email/dns";
import { effectiveDailyCap, type Warmup } from "@/lib/email/caps";
import { env } from "@/lib/env";
import { SENDER_PROVIDERS } from "@/lib/senders";

export async function approveSenderAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const cap = Number(fd.get("daily_send_cap") ?? 30);
    if (!Number.isFinite(cap) || cap < 1 || cap > 500) throw new Error("Daily cap must be between 1 and 500.");
    if (fd.get("confirm") !== "on") throw new Error("Tick the confirmation box to approve this sender.");
    const r = await db().from("integrations").update({ status: "active", enabled: true, approved_at: new Date().toISOString(), daily_send_cap: cap }).eq("id", id).in("provider", [...SENDER_PROVIDERS]).select("account_email").single();
    if (r.error) throw new Error(r.error.message);
    await logActivity({ actor: "owner", action: "integration.gmail.approved", entityType: "integration", entityId: id, details: { email: r.data.account_email, daily_send_cap: cap } });
    revalidatePath("/integrations");
    return `Approved ${r.data.account_email}`;
  });
}

export async function updateSenderCapAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const cap = Number(fd.get("daily_send_cap"));
    const cur = await db().from("integrations").select("daily_send_cap").eq("id", id).single();
    if (cur.error) throw new Error(cur.error.message);
    if (!Number.isFinite(cap) || cap < 1 || cap > 500) throw new Error("Daily cap must be between 1 and 500.");
    if (cap > (cur.data.daily_send_cap ?? 0) && fd.get("confirm") !== "on") {
      throw new Error("Increasing a sending limit needs your explicit approval: tick the confirmation box.");
    }
    await db().from("integrations").update({ daily_send_cap: cap }).eq("id", id);
    await logActivity({ actor: "owner", action: "integration.gmail.cap_changed", entityType: "integration", entityId: id, details: { from: cur.data.daily_send_cap, to: cap } });
    revalidatePath("/integrations");
  });
}

export async function disableIntegrationAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await db().from("integrations").update({ status: "disabled", enabled: false }).eq("id", id);
    await logActivity({ actor: "owner", action: "integration.disabled", entityType: "integration", entityId: id });
    revalidatePath("/integrations");
  });
}

export async function removeIntegrationAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await db().from("businesses").update({ default_sender_integration_id: null }).eq("default_sender_integration_id", id);
    await db().from("businesses").update({ calendar_integration_id: null }).eq("calendar_integration_id", id);
    const r = await db().from("integrations").delete().eq("id", id);
    if (r.error) throw new Error(r.error.message);
    await logActivity({ actor: "owner", action: "integration.removed", entityType: "integration", entityId: id });
    revalidatePath("/integrations");
  });
}

export async function testGmailAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const p = await getProfile(id);
    await db().from("integrations").update({ last_error: null }).eq("id", id);
    return `Connected to ${p.emailAddress} (${p.messagesTotal} messages). Read access works.`;
  });
}

export async function saveProviderKeyAction(provider: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const key = String(fd.get("api_key") ?? "").trim();
    if (!key) throw new Error("Enter a key, or use Remove key.");
    await saveProviderKey(provider, key);
    await logActivity({ actor: "owner", action: "provider.key_saved", details: { provider } });
    revalidatePath("/integrations");
    return "Key saved (encrypted)";
  });
}

export async function removeProviderKeyAction(provider: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await saveProviderKey(provider, null);
    revalidatePath("/integrations");
  });
}

export async function toggleProviderAction(provider: string, enable: boolean, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await setProviderEnabled(provider, enable, fd.get("approve_paid") === "on");
    await logActivity({ actor: "owner", action: enable ? "provider.enabled" : "provider.disabled", details: { provider, approved_paid: fd.get("approve_paid") === "on" } });
    revalidatePath("/integrations");
  });
}

export async function setProviderCapAction(provider: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const raw = String(fd.get("cap") ?? "").trim();
    await setProviderCap(provider, raw === "" ? null : Math.max(0, Math.floor(Number(raw))));
    revalidatePath("/integrations");
  });
}

// ---------------------------------------------------------------------------
// SMTP/IMAP mailboxes (e.g. Hostinger mail on your own domain)
// ---------------------------------------------------------------------------

function mailboxConfigFrom(fd: FormData, email: string): MailboxConfig {
  const custom = fd.get("preset") === "custom";
  const num = (k: string, d: number) => {
    const n = Number(fd.get(k) ?? d);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${k.replace("_", " ")} must be a port number`);
    return n;
  };
  const host = (k: string) => {
    const h = String(fd.get(k) ?? "").trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) throw new Error(`Enter a valid ${k.replace("_", " ")}`);
    return h;
  };
  const username = String(fd.get("username") ?? "").trim() || email;
  if (!custom) return { ...HOSTINGER_DEFAULTS, username };
  const smtp_port = num("smtp_port", 465);
  const imap_port = num("imap_port", 993);
  return { smtp_host: host("smtp_host"), smtp_port, smtp_secure: smtp_port === 465, imap_host: host("imap_host"), imap_port, imap_secure: imap_port === 993, username };
}

export async function connectMailboxAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const email = String(fd.get("email") ?? "").trim().toLowerCase();
    const password = String(fd.get("password") ?? "");
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Error("Enter the mailbox email address.");
    if (!password) throw new Error("Enter the mailbox password.");
    const cfg = mailboxConfigFrom(fd, email);
    const check = await verifyMailbox(cfg, password);
    const existing = await db().from("integrations").select("id, approved_at").eq("provider", "mailbox").eq("account_email", email).maybeSingle();
    const patch = {
      provider: "mailbox", kind: "password", account_email: email, label: email, config: cfg, encrypted_secret: encryptPassword(password),
      last_error: null, is_paid: false,
    };
    if (existing.data) {
      // Re-entering the password keeps an approved mailbox approved; anything else waits for approval.
      const r = await db().from("integrations").update({ ...patch, status: existing.data.approved_at ? "active" : "pending_approval" }).eq("id", existing.data.id);
      if (r.error) throw new Error(r.error.message);
    } else {
      const r = await db().from("integrations").insert({ ...patch, status: "pending_approval", enabled: false, daily_send_cap: 30, sync_state: {} });
      if (r.error) throw new Error(r.error.message);
    }
    await logActivity({ actor: "owner", action: "integration.mailbox.connected", details: { email, smtp: `${cfg.smtp_host}:${cfg.smtp_port}`, imap: `${cfg.imap_host}:${cfg.imap_port}` } });
    revalidatePath("/integrations");
    return existing.data?.approved_at
      ? `Updated ${email}. Sign-in works (${check.inboxMessages} messages in the inbox).`
      : `Connected ${email}. Sign-in works (${check.inboxMessages} messages in the inbox). Approve it below before it can send.`;
  });
}

export async function testMailboxAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const i = await db().from("integrations").select("account_email, config, encrypted_secret, status, approved_at").eq("id", id).eq("provider", "mailbox").single();
    if (i.error || !i.data.encrypted_secret) throw new Error("Mailbox not found or password missing.");
    const { password } = JSON.parse(decrypt(i.data.encrypted_secret, env().ENCRYPTION_KEY)) as { password: string };
    const check = await verifyMailbox(i.data.config as MailboxConfig, password);
    await db().from("integrations").update({ last_error: null, ...(i.data.status === "error" ? { status: i.data.approved_at ? "active" : "pending_approval" } : {}) }).eq("id", id);
    revalidatePath("/integrations");
    return `Sending and reading both work for ${i.data.account_email} (${check.inboxMessages} messages in the inbox). No email was sent.`;
  });
}

/** SPF / DKIM / DMARC / MX lookup for the sender's domain. Saved on the integration for display. */
export async function checkSenderDnsAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const i = await db().from("integrations").select("account_email, config").eq("id", id).single();
    if (i.error || !i.data.account_email) throw new Error("Sender not found");
    const domain = String(i.data.account_email).split("@")[1];
    const r = await checkDomain(domain);
    await db().from("integrations").update({ config: { ...((i.data.config as object) ?? {}), dns: r } }).eq("id", id);
    revalidatePath("/integrations");
    const bad = [r.spf, r.dkim, r.dmarc, r.mx].filter((x) => !x.ok).length;
    return bad ? `${domain}: ${bad} problem(s) found. See the details on the card.` : `${domain}: SPF, DKIM, DMARC and MX all look good.`;
  });
}

/** Gradual ramp of the daily cap: starts at `start`, adds `increment` per day, never above the approved cap. */
export async function setWarmupAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const i = await db().from("integrations").select("account_email, config, daily_send_cap").eq("id", id).single();
    if (i.error) throw new Error(i.error.message);
    const cfg = (i.data.config ?? {}) as { warmup?: Warmup };
    const enabled = fd.get("warmup_enabled") === "on";
    const start = Math.max(1, Math.min(50, Math.floor(Number(fd.get("warmup_start") ?? 5))));
    const increment = Math.max(0, Math.min(20, Math.floor(Number(fd.get("warmup_increment") ?? 2))));
    const restart = fd.get("warmup_restart") === "on";
    const warmup: Warmup = { enabled, start, increment, started_at: enabled ? (!restart && cfg.warmup?.started_at) || new Date().toISOString() : cfg.warmup?.started_at };
    await db().from("integrations").update({ config: { ...cfg, warmup } }).eq("id", id);
    await logActivity({ actor: "owner", action: "integration.warmup_changed", entityType: "integration", entityId: id, details: { enabled, start, increment } });
    revalidatePath("/integrations");
    const today = effectiveDailyCap({ daily_send_cap: i.data.daily_send_cap, config: { warmup } });
    return enabled ? `Warm-up on: ${today}/day today, +${increment} per day up to ${i.data.daily_send_cap ?? 30}/day.` : "Warm-up off: the full daily cap applies.";
  });
}
