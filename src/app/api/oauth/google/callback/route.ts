import { NextResponse, type NextRequest } from "next/server";
import { ownerOrNull } from "@/lib/auth";
import { exchangeCode, sealTokens, GOOGLE_SCOPES, type GooglePurpose } from "@/lib/google/oauth";
import { verifySignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { db } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";

export async function GET(req: NextRequest) {
  const back = (q: string) => NextResponse.redirect(new URL(`/integrations?${q}`, env().APP_URL));
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.redirect(new URL("/login", env().APP_URL));
  const sp = req.nextUrl.searchParams;
  if (sp.get("error")) return back(`error=${encodeURIComponent(sp.get("error")!)}`);
  const state = verifySignedToken<{ purpose: GooglePurpose; nonce: string }>(sp.get("state") ?? "", env().ENCRYPTION_KEY);
  const nonce = req.cookies.get("g_oauth_nonce")?.value;
  if (!state || !nonce || state.nonce !== nonce) return back("error=invalid_state");
  const code = sp.get("code");
  if (!code) return back("error=missing_code");

  try {
    const { email, scopes, tokens } = await exchangeCode(code);
    const needed = GOOGLE_SCOPES[state.purpose].filter((s) => s.startsWith("https://"));
    const missing = needed.filter((s) => !scopes.includes(s));
    if (missing.length) return back(`error=${encodeURIComponent(`missing_scopes:${missing.map((m) => m.split("/").pop()).join(",")}`)}`);

    const existing = await db().from("integrations").select("id, status, approved_at, encrypted_secret").eq("provider", state.purpose).eq("account_email", email).maybeSingle();
    let refresh = tokens.refresh_token;
    if (!refresh && existing.data?.encrypted_secret) {
      // Google omits the refresh token on re-consent sometimes; keep the stored one.
      const { decrypt } = await import("@/lib/crypto");
      refresh = (JSON.parse(decrypt(existing.data.encrypted_secret, env().ENCRYPTION_KEY)) as { refresh_token: string }).refresh_token;
    }
    if (!refresh) return back("error=no_refresh_token");
    const sealed = sealTokens({ refresh_token: refresh, access_token: tokens.access_token, expires_at: tokens.expires_at });
    // A new Gmail sender identity needs explicit owner approval before it can send.
    const approved = state.purpose === "google_calendar" || Boolean(existing.data?.approved_at);
    const patch = {
      provider: state.purpose, kind: "oauth", account_email: email, label: email, scopes,
      encrypted_secret: sealed, token_expires_at: new Date(tokens.expires_at ?? Date.now()).toISOString(),
      status: approved ? "active" : "pending_approval", enabled: approved, last_error: null,
      approved_at: state.purpose === "google_calendar" ? new Date().toISOString() : existing.data?.approved_at ?? null,
    };
    const res = existing.data
      ? await db().from("integrations").update(patch).eq("id", existing.data.id).select("id").single()
      : await db().from("integrations").insert({ ...patch, daily_send_cap: state.purpose === "gmail" ? 30 : null }).select("id").single();
    if (res.error) throw new Error(res.error.message);
    await logActivity({ actor: "owner", action: `integration.${state.purpose}.connected`, entityType: "integration", entityId: res.data.id, details: { email, approved } });
    const out = back(`connected=${state.purpose}`);
    out.cookies.delete("g_oauth_nonce");
    return out;
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message.slice(0, 200) : "oauth_failed")}`);
  }
}
