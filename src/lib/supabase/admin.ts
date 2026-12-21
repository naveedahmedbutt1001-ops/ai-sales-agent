import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

let admin: SupabaseClient | null = null;

/**
 * Service-role client. Bypasses RLS: use ONLY on the server, after
 * requireOwner() or inside the authenticated cron endpoint.
 */
export function db(): SupabaseClient {
  if (!admin) {
    const e = env();
    admin = createClient(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return admin;
}

/** Throw on Supabase errors so callers never silently use partial data. */
export function must<T>(res: { data: T; error: { message: string; code?: string } | null }, context: string): NonNullable<T> {
  if (res.error) throw new Error(`${context}: ${res.error.message}${res.error.code ? ` (${res.error.code})` : ""}`);
  if (res.data == null) throw new Error(`${context}: no data`);
  return res.data as NonNullable<T>;
}
