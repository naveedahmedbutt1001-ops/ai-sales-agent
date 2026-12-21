"use server";
import { act, type ActionResult } from "@/lib/action";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { enqueue } from "@/lib/jobs/queue";
import { logActivity } from "@/lib/activity";
import { fnum, fstr, fuuid } from "@/lib/form";
import { db } from "@/lib/supabase/admin";

export async function startDiscoveryAction(fd: FormData): Promise<ActionResult> {
  return act(async () => {
    await requireOwner();
    const businessId = fuuid(fd, "business_id");
    const request = fstr(fd, "request");
    if (!request) throw new Error("Describe what to find, e.g. “Find 50 independent restaurants in London”.");
    const segment = fstr(fd, "icp_segment_id");
    if (segment) {
      const s = await db().from("icp_segments").select("business_id").eq("id", segment).single();
      if (s.data?.business_id !== businessId) throw new Error("That segment belongs to another business.");
    }
    const limitRaw = fstr(fd, "limit");
    await enqueue({ type: "discovery.run", businessId, payload: { request, icp_segment_id: segment, ...(limitRaw ? { limit: fnum(fd, "limit", 25) } : {}) }, priority: 4 });
    await logActivity({ businessId, actor: "owner", action: "discovery.requested", details: { request } });
    revalidatePath("/discovery");
    return "Discovery queued. It runs in the background.";
  });
}
