"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";
import { saveProviderKey, setProviderCap, setProviderEnabled } from "@/lib/providers/registry";
import { getProfile } from "@/lib/google/gmail";

export async function approveSenderAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const cap = Number(fd.get("daily_send_cap") ?? 30);
    if (!Number.isFinite(cap) || cap < 1 || cap > 500) throw new Error("Daily cap must be between 1 and 500.");
    if (fd.get("confirm") !== "on") throw new Error("Tick the confirmation box to approve this sender.");
    const r = await db().from("integrations").update({ status: "active", enabled: true, approved_at: new Date().toISOString(), daily_send_cap: cap }).eq("id", id).eq("provider", "gmail").select("account_email").single();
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
