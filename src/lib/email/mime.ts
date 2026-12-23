import { randomUUID } from "node:crypto";

/** RFC 2047 encode a header value when it contains non-ASCII characters. */
export function encodeHeader(v: string): string {
  return /^[\x00-\x7F]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

function formatAddress(email: string, name?: string | null) {
  if (!name) return email;
  const safe = name.replace(/["\r\n]/g, "");
  return `${encodeHeader(safe) === safe ? `"${safe}"` : encodeHeader(safe)} <${email}>`;
}

export type MimeInput = {
  from: string;
  fromName?: string | null;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  listUnsubscribeUrl?: string | null;
  listUnsubscribeMailto?: string | null;
  messageIdDomain?: string;
};

/** Builds a plain-text RFC 5322 message, base64url encoded for the Gmail API. */
export function buildMime(m: MimeInput): { raw: string; messageId: string } {
  for (const v of [m.from, m.to, m.subject, m.fromName ?? "", m.inReplyTo ?? "", m.references ?? ""]) {
    if (/[\r\n]/.test(v)) throw new Error("Header injection attempt blocked");
  }
  const domain = m.messageIdDomain ?? m.from.split("@")[1] ?? "localhost";
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: ${formatAddress(m.from, m.fromName)}`,
    `To: ${m.to}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Message-ID: ${messageId}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`);
  if (m.references || m.inReplyTo) headers.push(`References: ${m.references ?? m.inReplyTo}`);
  const unsub = [m.listUnsubscribeUrl ? `<${m.listUnsubscribeUrl}>` : null, m.listUnsubscribeMailto ? `<${m.listUnsubscribeMailto}>` : null].filter(Boolean);
  if (unsub.length) headers.push(`List-Unsubscribe: ${unsub.join(", ")}`);
  if (m.listUnsubscribeUrl) headers.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  const body = Buffer.from(m.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
  const raw = `${headers.join("\r\n")}\r\n\r\n${body}`;
  return { raw: Buffer.from(raw, "utf8").toString("base64url"), messageId };
}

/** Body text + signature + compliance footer. */
export function composeBody(opts: {
  body: string;
  signature?: string | null;
  senderName?: string | null;
  businessName: string;
  postalAddress?: string | null;
  unsubscribeUrl?: string | null;
}) {
  const parts = [opts.body.trim()];
  if (opts.signature?.trim()) parts.push(opts.signature.trim());
  else if (opts.senderName) parts.push(`${opts.senderName}\n${opts.businessName}`);
  const footer: string[] = [];
  if (opts.postalAddress) footer.push(`${opts.businessName}, ${opts.postalAddress}`);
  if (opts.unsubscribeUrl) footer.push(`If you'd rather not hear from us, reply "unsubscribe" or click: ${opts.unsubscribeUrl}`);
  if (footer.length) parts.push(`--\n${footer.join("\n")}`);
  return parts.join("\n\n");
}

/** Meeting invite: plain text plus a text/calendar part, which mail apps show as an invitation with Accept/Decline. */
export function buildInviteMime(m: { from: string; fromName?: string | null; to: string; cc: string[]; subject: string; text: string; ics: string; method: "REQUEST" | "CANCEL" }) {
  for (const v of [m.from, m.to, m.subject, m.fromName ?? "", ...m.cc]) {
    if (/[\r\n]/.test(v)) throw new Error("Header injection attempt blocked");
  }
  const domain = m.from.split("@")[1] ?? "localhost";
  const messageId = `<${randomUUID()}@${domain}>`;
  const boundary = `b_${randomUUID().replace(/-/g, "")}`;
  const b64 = (s: string) => Buffer.from(s.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
  const headers = [
    `From: ${formatAddress(m.from, m.fromName)}`, `To: ${m.to}`, ...(m.cc.length ? [`Cc: ${m.cc.join(", ")}`] : []),
    `Subject: ${encodeHeader(m.subject)}`, `Message-ID: ${messageId}`, `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const body = [
    `--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", b64(m.text),
    `--${boundary}`, `Content-Type: text/calendar; charset="UTF-8"; method=${m.method}`, "Content-Transfer-Encoding: base64", "", b64(m.ics),
    `--${boundary}--`, "",
  ];
  const raw = `${headers.join("\r\n")}\r\n\r\n${body.join("\r\n")}`;
  return { raw: Buffer.from(raw, "utf8").toString("base64url"), messageId };
}
