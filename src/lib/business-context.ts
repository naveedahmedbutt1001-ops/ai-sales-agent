import "server-only";
import { cookies } from "next/headers";
import { db, must } from "@/lib/supabase/admin";

export const BUSINESS_COOKIE = "biz";

export type BusinessSummary = { id: string; name: string; slug: string; status: string; website: string | null };

export async function listBusinesses(includeArchived = false): Promise<BusinessSummary[]> {
  let q = db().from("businesses").select("id, name, slug, status, website").order("name");
  if (!includeArchived) q = q.eq("status", "active");
  return must(await q, "list businesses") as BusinessSummary[];
}

/** Selected business id from the global selector, or null for "All businesses". */
export async function selectedBusinessId(): Promise<string | null> {
  const v = (await cookies()).get(BUSINESS_COOKIE)?.value;
  if (!v || v === "all") return null;
  return /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

export async function selectedBusiness(): Promise<BusinessSummary | null> {
  const id = await selectedBusinessId();
  if (!id) return null;
  const r = await db().from("businesses").select("id, name, slug, status, website").eq("id", id).maybeSingle();
  return (r.data as BusinessSummary | null) ?? null;
}

/** Load a business by id; throws if missing so actions never write to a wrong business. */
export async function getBusiness(id: string) {
  return must(await db().from("businesses").select("*").eq("id", id).single(), "load business");
}
