import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { decrypt, encrypt } from "@/lib/crypto";
import { ConfigurationRequiredError, RetryableError } from "@/lib/errors";

export const GOOGLE_SCOPES = {
  // Least privilege: send + read (to detect replies/bounces). No delete/modify.
  gmail: ["openid", "email", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"],
  google_calendar: ["openid", "email", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.freebusy"],
} as const;

export type GooglePurpose = keyof typeof GOOGLE_SCOPES;

type TokenSet = { refresh_token: string; access_token?: string; expires_at?: number };

export function googleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function redirectUri() {
  return `${env().APP_URL.replace(/\/$/, "")}/api/oauth/google/callback`;
}

export function buildAuthUrl(purpose: GooglePurpose, state: string, loginHint?: string) {
  const e = env();
  if (!e.GOOGLE_CLIENT_ID) throw new ConfigurationRequiredError("google", "GOOGLE_CLIENT_ID is not set");
  const p = new URLSearchParams({
    client_id: e.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: GOOGLE_SCOPES[purpose].join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
  });
  if (loginHint) p.set("login_hint", loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function tokenRequest(body: Record<string, string>) {
  const e = env();
  if (!e.GOOGLE_CLIENT_ID || !e.GOOGLE_CLIENT_SECRET) throw new ConfigurationRequiredError("google", "Google OAuth client is not configured");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: e.GOOGLE_CLIENT_ID, client_secret: e.GOOGLE_CLIENT_SECRET, ...body }),
  });
  const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string; error?: string; error_description?: string };
  if (!res.ok) {
    if (res.status >= 500) throw new RetryableError(`Google token endpoint ${res.status}`);
    throw new Error(`Google OAuth error: ${json.error ?? res.status} ${json.error_description ?? ""}`.trim());
  }
  return json;
}

export async function exchangeCode(code: string) {
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  if (!t.access_token) throw new Error("Google returned no access token");
  const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` } });
  const user = (await info.json()) as { email?: string; email_verified?: boolean };
  if (!user.email) throw new Error("Could not read the Google account email");
  return {
    email: user.email.toLowerCase(),
    scopes: (t.scope ?? "").split(" ").filter(Boolean),
    tokens: { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 } as Partial<TokenSet>,
  };
}

export function sealTokens(tokens: TokenSet) {
  return encrypt(JSON.stringify(tokens), env().ENCRYPTION_KEY);
}

/** Returns a valid access token for an integration, refreshing and re-encrypting when needed. */
export async function accessToken(integrationId: string): Promise<{ token: string; email: string }> {
  const row = must(await db().from("integrations").select("id, encrypted_secret, account_email, status").eq("id", integrationId).single(), "load integration");
  if (!row.encrypted_secret) throw new ConfigurationRequiredError("google", "Google account is not connected");
  const tokens = JSON.parse(decrypt(row.encrypted_secret, env().ENCRYPTION_KEY)) as TokenSet;
  if (tokens.access_token && tokens.expires_at && tokens.expires_at - Date.now() > 120_000) {
    return { token: tokens.access_token, email: row.account_email as string };
  }
  try {
    const t = await tokenRequest({ refresh_token: tokens.refresh_token, grant_type: "refresh_token" });
    const next: TokenSet = { refresh_token: t.refresh_token ?? tokens.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 };
    await db().from("integrations").update({ encrypted_secret: sealTokens(next), token_expires_at: new Date(next.expires_at!).toISOString(), last_error: null }).eq("id", integrationId);
    return { token: next.access_token!, email: row.account_email as string };
  } catch (e) {
    if (e instanceof RetryableError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    await db().from("integrations").update({ status: "error", last_error: `Token refresh failed: ${msg}. Reconnect this account.` }).eq("id", integrationId);
    throw new ConfigurationRequiredError("google", `Google token refresh failed for ${row.account_email}: ${msg}`);
  }
}

export async function googleFetch<T>(integrationId: string, url: string, init: RequestInit = {}): Promise<T> {
  const { token } = await accessToken(integrationId);
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  if (res.status === 429 || res.status >= 500) throw new RetryableError(`Google API ${res.status} for ${new URL(url).pathname}`, Number(res.headers.get("retry-after")) || undefined);
  const text = await res.text();
  if (!res.ok) {
    let reason = "";
    let message = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } };
      reason = j.error?.errors?.[0]?.reason ?? "";
      message = j.error?.message ?? message;
    } catch { /* not JSON */ }
    if (res.status === 403 && /rateLimit|quota/i.test(reason)) throw new RetryableError(`Google API rate limit (${reason})`, 300);
    if (res.status === 401 || res.status === 403) {
      // The request was rejected before doing anything: mark the connection broken so sending pauses until reconnected.
      await db().from("integrations").update({ status: "error", last_error: `Google rejected the saved sign-in (${res.status}${reason ? ` ${reason}` : ""}): ${message}. Reconnect on the Integrations page.` }).eq("id", integrationId);
      throw new ConfigurationRequiredError("google", `Google rejected the saved sign-in (${res.status}${reason ? ` ${reason}` : ""}). Reconnect this account on the Integrations page.`);
    }
    throw new Error(`Google API ${res.status}${reason ? ` ${reason}` : ""}: ${message}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}
