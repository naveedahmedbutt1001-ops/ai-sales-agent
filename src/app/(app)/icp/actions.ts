"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { fstr, fuuid, flines, fnum } from "@/lib/form";

export async function generateIcpAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const businessId = fuuid(fd, "business_id");
    const request = fstr(fd, "request") ?? "Identify the best customer segments for this business.";
    await enqueue({ type: "icp.generate", businessId, payload: { request }, priority: 5 });
    await logActivity({ businessId, actor: "owner", action: "icp.requested", details: { request } });
    revalidatePath("/icp");
    return "ICP generation queued";
  });
}

export async function setSegmentStatusAction(id: string, status: "approved" | "rejected" | "suggested"): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const r = await db().from("icp_segments").update({ status }).eq("id", id).select("business_id").single();
    if (r.error) throw new Error(r.error.message);
    await logActivity({ businessId: r.data.business_id, actor: "owner", action: `icp.${status}`, entityType: "icp_segment", entityId: id });
    revalidatePath("/icp");
  });
}

export async function updateSegmentAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const r = await db().from("icp_segments").update({
      name: fstr(fd, "name"), industry: fstr(fd, "industry"), company_type: fstr(fd, "company_type"), geography: fstr(fd, "geography"),
      company_size: fstr(fd, "company_size"), decision_maker_titles: flines(fd, "decision_maker_titles"), business_needs: flines(fd, "business_needs"),
      search_keywords: flines(fd, "search_keywords"), sic_codes: flines(fd, "sic_codes").filter((c) => /^\d{5}$/.test(c)),
      suitability_score: Math.max(0, Math.min(100, fnum(fd, "suitability_score", 50))),
    }).eq("id", id);
    if (r.error) throw new Error(r.error.message);
    revalidatePath("/icp");
  });
}

export async function deleteSegmentAction(id: string): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    await db().from("icp_segments").delete().eq("id", id);
    revalidatePath("/icp");
  });
}

export async function discoverFromSegmentAction(id: string, fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const seg = await db().from("icp_segments").select("business_id, name, geography, status").eq("id", id).single();
    if (seg.error) throw new Error(seg.error.message);
    if (seg.data.status !== "approved") throw new Error("Approve the segment before searching for companies.");
    const limit = Math.max(1, Math.min(500, fnum(fd, "limit", 25)));
    await enqueue({ type: "discovery.run", businessId: seg.data.business_id, payload: { request: `${seg.data.name} in ${seg.data.geography}`, icp_segment_id: id, limit }, priority: 4 });
    revalidatePath("/discovery");
    return "Company discovery queued";
  });
}
