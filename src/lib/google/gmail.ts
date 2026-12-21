import "server-only";
import { googleFetch } from "@/lib/google/oauth";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export type GmailHeader = { name: string; value: string };
type GmailPart = { mimeType?: string; filename?: string; headers?: GmailHeader[]; body?: { data?: string; size?: number }; parts?: GmailPart[] };
export type GmailMessage = { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; historyId?: string; payload?: GmailPart };

export async function sendRaw(integrationId: string, raw: string, threadId?: string | null) {
  return googleFetch<{ id: string; threadId: string; labelIds?: string[] }>(integrationId, `${API}/messages/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(threadId ? { raw, threadId } : { raw }),
  });
}

export async function getProfile(integrationId: string) {
  return googleFetch<{ emailAddress: string; historyId: string; messagesTotal: number }>(integrationId, `${API}/profile`);
}

export async function getMessage(integrationId: string, id: string) {
  return googleFetch<GmailMessage>(integrationId, `${API}/messages/${encodeURIComponent(id)}?format=full`);
}

export async function listHistory(integrationId: string, startHistoryId: string, pageToken?: string) {
  const p = new URLSearchParams({ startHistoryId, historyTypes: "messageAdded", maxResults: "200" });
  if (pageToken) p.set("pageToken", pageToken);
  return googleFetch<{ history?: { messagesAdded?: { message: { id: string; threadId: string; labelIds?: string[] } }[] }[]; historyId: string; nextPageToken?: string }>(
    integrationId, `${API}/history?${p}`);
}

export async function listRecent(integrationId: string, query: string, max = 100) {
  const p = new URLSearchParams({ q: query, maxResults: String(max) });
  return googleFetch<{ messages?: { id: string; threadId: string }[] }>(integrationId, `${API}/messages?${p}`);
}

export async function watchInbox(integrationId: string, topicName: string) {
  return googleFetch<{ historyId: string; expiration: string }>(integrationId, `${API}/watch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topicName, labelIds: ["INBOX"], labelFilterBehavior: "include" }),
  });
}

export function header(m: GmailMessage, name: string): string | null {
  return m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
}

function decode(data?: string) {
  return data ? Buffer.from(data, "base64url").toString("utf8") : "";
}

/** Prefer text/plain; fall back to stripped HTML. Also returns delivery-status parts for bounces. */
export function bodyText(m: GmailMessage): { text: string; deliveryStatus: string | null } {
  let plain = "";
  let html = "";
  let delivery: string | null = null;
  const walk = (p?: GmailPart) => {
    if (!p) return;
    const t = (p.mimeType ?? "").toLowerCase();
    if (t === "text/plain" && !plain) plain = decode(p.body?.data);
    else if (t === "text/html" && !html) html = decode(p.body?.data);
    else if (t === "message/delivery-status") delivery = decode(p.body?.data) || delivery;
    p.parts?.forEach(walk);
  };
  walk(m.payload);
  const text = plain || html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  return { text: text.trim(), deliveryStatus: delivery };
}

/** Strip quoted history so classification sees only the new reply. */
export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    if (/^On .+wrote:$/i.test(l.trim()) || /^-{2,}\s*Original Message/i.test(l.trim()) || /^From: .+/i.test(l.trim()) && out.length > 2) break;
    if (l.trim().startsWith(">")) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}

export function parseAddress(v: string | null): { email: string | null; name: string | null } {
  if (!v) return { email: null, name: null };
  const m = v.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/);
  if (m) return { name: m[1].trim() || null, email: m[2].trim().toLowerCase() };
  const e = v.match(/[^\s<>]+@[^\s<>]+/);
  return { email: e ? e[0].toLowerCase() : null, name: null };
}
