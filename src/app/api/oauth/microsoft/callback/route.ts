import { NextResponse, type NextRequest } from "next/server";
import { ownerOrNull } from "@/lib/auth";
import { exchangeMicrosoftCode, sealMicrosoftTokens } from "@/lib/microsoft/graph";
import { verifySignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { db } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";

export async function GET(req: NextRequest) {
  const back = (q: string) => NextResponse.redirect(new URL(`/integrations?${q}`, env().APP_URL));
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.redirect(new URL("/login", env().APP_URL));
  const sp = req.nextUrl.searchParams;
  if (sp.get("error")) return back(`error=${encodeURIComponent(`${sp.get("error")}: ${(sp.get("error_description") ?? "").slice(0, 150)}`)}`);
  const state = verifySignedToken<{ purpose: string; nonce: string }>(sp.get("state") ?? "", env().ENCRYPTION_KEY);
  const nonce = req.cookies.get("ms_oauth_nonce")?.value;
  if (!state || state.purpose !== "outlook_calendar" || !nonce || state.nonce !== nonce) return back("error=invalid_state");
  const code = sp.get("code");
  if (!code) return back("error=missing_code");
  try {
    const { email, scopes, tokens } = await exchangeMicrosoftCode(code);
    if (!scopes.some((s) => /calendars\.readwrite$/i.test(s))) return back("error=missing_scopes:Calendars.ReadWrite");
    const patch = {
      provider: "outlook_calendar", kind: "oauth", account_email: email, label: email, scopes,
      encrypted_secret: sealMicrosoftTokens(tokens), token_expires_at: new Date(tokens.expires_at ?? Date.now()).toISOString(),
      status: "active", enabled: true, last_error: null, approved_at: new Date().toISOString(),
    };
    const existing = await db().from("integrations").select("id").eq("provider", "outlook_calendar").eq("account_email", email).maybeSingle();
    const res = existing.data
      ? await db().from("integrations").update(patch).eq("id", existing.data.id).select("id").single()
      : await db().from("integrations").insert(patch).select("id").single();
    if (res.error) throw new Error(res.error.message);
    // Businesses without a calendar yet start using this one; change it per business in its settings.
    await db().from("businesses").update({ calendar_integration_id: res.data.id }).is("calendar_integration_id", null);
    await logActivity({ actor: "owner", action: "integration.outlook_calendar.connected", entityType: "integration", entityId: res.data.id, details: { email } });
    const out = back("connected=outlook_calendar");
    out.cookies.delete("ms_oauth_nonce");
    return out;
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message.slice(0, 200) : "oauth_failed")}`);
  }
}
