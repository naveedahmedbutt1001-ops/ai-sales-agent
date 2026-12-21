import "server-only";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";
import { db } from "@/lib/supabase/admin";
import { env } from "@/lib/env";

export type Owner = { id: string; email: string };

/**
 * Single-owner authorisation. The signed-in Supabase user must match
 * OWNER_EMAIL. The first successful check registers the user in app_owner,
 * which the RLS policies use.
 */
export async function getOwner(): Promise<Owner | null> {
  const supabase = await supabaseServer();
  const { data } = await supabase.auth.getUser();
  const user = data.user;
  if (!user?.email) return null;
  if (user.email.toLowerCase() !== env().OWNER_EMAIL.toLowerCase()) return null;
  await db().from("app_owner").upsert({ user_id: user.id, email: user.email }, { onConflict: "user_id" });
  return { id: user.id, email: user.email };
}

export async function requireOwner(): Promise<Owner> {
  const owner = await getOwner();
  if (!owner) redirect("/login?error=not_owner");
  return owner;
}

/** For route handlers: returns null instead of redirecting. */
export async function ownerOrNull(): Promise<Owner | null> {
  try {
    return await getOwner();
  } catch {
    return null;
  }
}
