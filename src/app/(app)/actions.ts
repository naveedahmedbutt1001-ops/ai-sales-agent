"use server";
import { cookies } from "next/headers";
import { requireOwner } from "@/lib/auth";
import { BUSINESS_COOKIE } from "@/lib/business-context";
import { supabaseServer } from "@/lib/supabase/server";
import { redirect } from "next/navigation";

export async function selectBusinessAction(id: string) {
  await requireOwner();
  const value = id === "all" || /^[0-9a-f-]{36}$/i.test(id) ? id : "all";
  (await cookies()).set(BUSINESS_COOKIE, value, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 365 });
}

export async function signOutAction() {
  const s = await supabaseServer();
  await s.auth.signOut();
  redirect("/login");
}
