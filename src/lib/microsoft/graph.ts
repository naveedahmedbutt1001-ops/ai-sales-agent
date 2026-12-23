import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { decrypt, encrypt } from "@/lib/crypto";
import { ConfigurationRequiredError, RetryableError } from "@/lib/errors";

/**
 * Microsoft sign-in (Outlook.com personal accounts and Microsoft 365) for the calendar only.
 * Least privilege: read/write the user's own calendar, plus a refresh token (offline_access).
 */
export const MICROSOFT_SCOPES = ["openid", "email", "offline_access", "User.Read", "Calendars.ReadWrite"];
const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const GRAPH = "https://graph.microsoft.com/v1.0";

type TokenSet = { refresh_token: string; access_token?: string; expires_at?: number };

export function microsoftConfigured() {
  return Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET);
}

export function microsoftRedirectUri() {
  return `${env().APP_URL.replace(/\/$/, "")}/api/oauth/microsoft/callback`;
}

export function buildMicrosoftAuthUrl(state: string) {
  const e = env();
  if (!e.MICROSOFT_CLIENT_ID) throw new ConfigurationRequiredError("microsoft", "MICROSOFT_CLIENT_ID is not set");
  const p = new URLSearchParams({
    client_id: e.MICROSOFT_CLIENT_ID, redirect_uri: microsoftRedirectUri(), response_type: "code", response_mode: "query",
    scope: MICROSOFT_SCOPES.join(" "), prompt: "select_account", state,
  });
  return `${AUTHORITY}/authorize?${p}`;
}

async function tokenRequest(body: Record<string, string>) {
  const e = env();
  if (!e.MICROSOFT_CLIENT_ID || !e.MICROSOFT_CLIENT_SECRET) throw new ConfigurationRequiredError("microsoft", "Microsoft app is not configured");
  const res = await fetch(`${AUTHORITY}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: e.MICROSOFT_CLIENT_ID, client_secret: e.MICROSOFT_CLIENT_SECRET, scope: MICROSOFT_SCOPES.join(" "), ...body }),
  });
  const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
  if (!res.ok) {
    if (res.status >= 500) throw new RetryableError(`Microsoft token endpoint ${res.status}`);
    throw new Error(`Microsoft sign-in error: ${json.error ?? res.status} ${(json.error_description ?? "").split("\r\n")[0]}`.trim());
  }
  return json;
}

export async function exchangeMicrosoftCode(code: string) {
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: microsoftRedirectUri() });
  if (!t.access_token || !t.refresh_token) throw new Error("Microsoft returned no tokens");
  const me = await fetch(`${GRAPH}/me?$select=mail,userPrincipalName`, { headers: { Authorization: `Bearer ${t.access_token}` } });
  const user = (await me.json()) as { mail?: string | null; userPrincipalName?: string };
  const email = (user.mail ?? user.userPrincipalName ?? "").toLowerCase();
  if (!email) throw new Error("Could not read the Microsoft account email");
  return {
    email,
    scopes: (t.scope ?? "").split(" ").filter(Boolean),
    tokens: { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 } as TokenSet,
  };
}

export function sealMicrosoftTokens(tokens: TokenSet) {
  return encrypt(JSON.stringify(tokens), env().ENCRYPTION_KEY);
}

async function accessToken(integrationId: string): Promise<string> {
  const row = must(await db().from("integrations").select("encrypted_secret, account_email").eq("id", integrationId).single(), "load integration");
  if (!row.encrypted_secret) throw new ConfigurationRequiredError("microsoft", "Outlook calendar is not connected");
  const tokens = JSON.parse(decrypt(row.encrypted_secret, env().ENCRYPTION_KEY)) as TokenSet;
  if (tokens.access_token && tokens.expires_at && tokens.expires_at - Date.now() > 120_000) return tokens.access_token;
  try {
    const t = await tokenRequest({ refresh_token: tokens.refresh_token, grant_type: "refresh_token" });
    // Microsoft rotates refresh tokens: always store the newest one.
    const next: TokenSet = { refresh_token: t.refresh_token ?? tokens.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 };
    await db().from("integrations").update({ encrypted_secret: sealMicrosoftTokens(next), token_expires_at: new Date(next.expires_at!).toISOString(), last_error: null }).eq("id", integrationId);
    return next.access_token!;
  } catch (e) {
    if (e instanceof RetryableError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    await db().from("integrations").update({ status: "error", last_error: `Sign-in refresh failed: ${msg}. Reconnect Outlook Calendar.` }).eq("id", integrationId);
    throw new ConfigurationRequiredError("microsoft", `Outlook sign-in expired for ${row.account_email}. Reconnect it on the Integrations page.`);
  }
}

export async function graphFetch<T>(integrationId: string, path: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken(integrationId);
  const res = await fetch(`${GRAPH}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.timezone="UTC"', ...(init.headers ?? {}) } });
  if (res.status === 429 || res.status >= 500) throw new RetryableError(`Microsoft Graph ${res.status}`, Number(res.headers.get("retry-after")) || undefined);
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try { message = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error?.message ?? message; } catch { /* not JSON */ }
    if (res.status === 401 || res.status === 403) {
      await db().from("integrations").update({ status: "error", last_error: `Microsoft rejected the saved sign-in (${res.status}): ${message}. Reconnect on the Integrations page.` }).eq("id", integrationId);
      throw new ConfigurationRequiredError("microsoft", `Microsoft rejected the saved sign-in (${res.status}). Reconnect Outlook Calendar.`);
    }
    throw Object.assign(new Error(`Microsoft Graph ${res.status}: ${message}`), { status: res.status });
  }
  return (text ? JSON.parse(text) : {}) as T;
}

type GraphEvent = { start: { dateTime: string }; end: { dateTime: string }; showAs?: string; isCancelled?: boolean };

/** Graph returns UTC times without a zone suffix when Prefer: outlook.timezone="UTC" is sent. */
export const graphUtc = (s: string) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`).toISOString();

/** Busy periods from the user's own calendar (personal accounts have no free/busy endpoint, so read the calendar view). */
export async function outlookBusy(integrationId: string, timeMin: Date, timeMax: Date) {
  const out: { start: string; end: string }[] = [];
  let next: string | null = `/me/calendarView?${new URLSearchParams({ startDateTime: timeMin.toISOString(), endDateTime: timeMax.toISOString(), $select: "start,end,showAs,isCancelled", $top: "200" })}`;
  for (let page = 0; next && page < 5; page++) {
    const r: { value: GraphEvent[]; "@odata.nextLink"?: string } = await graphFetch(integrationId, next);
    for (const ev of r.value) {
      if (ev.isCancelled || ev.showAs === "free") continue;
      out.push({ start: graphUtc(ev.start.dateTime), end: graphUtc(ev.end.dateTime) });
    }
    next = r["@odata.nextLink"] ? r["@odata.nextLink"].replace(GRAPH, "") : null;
  }
  return out;
}

/** Creates the event and sends the invitation to the attendee (Graph does this for events with attendees). */
export async function outlookCreateEvent(integrationId: string, ev: { summary: string; description?: string; start: Date; end: Date; timeZone: string; attendeeEmail: string; extraAttendees?: string[]; requestId: string }) {
  const body = {
    subject: ev.summary,
    body: { contentType: "text", content: ev.description ?? "" },
    start: { dateTime: ev.start.toISOString().replace("Z", ""), timeZone: "UTC" },
    end: { dateTime: ev.end.toISOString().replace("Z", ""), timeZone: "UTC" },
    attendees: [...new Set([ev.attendeeEmail, ...(ev.extraAttendees ?? [])])].map((address) => ({ emailAddress: { address }, type: "required" })),
    transactionId: ev.requestId,
    isOnlineMeeting: true,
  };
  type Created = { id: string; webLink?: string; onlineMeeting?: { joinUrl?: string } | null };
  let created: Created;
  try {
    created = await graphFetch<Created>(integrationId, "/me/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    // Some accounts cannot create an online meeting link: book the event without one.
    if ((e as { status?: number }).status !== 400) throw e;
    created = await graphFetch<Created>(integrationId, "/me/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, isOnlineMeeting: false }) });
  }
  return { id: created.id, htmlLink: created.webLink ?? "", meetLink: created.onlineMeeting?.joinUrl ?? null };
}
