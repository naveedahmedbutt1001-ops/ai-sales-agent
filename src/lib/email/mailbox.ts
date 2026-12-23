import "server-only";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import { db, must } from "@/lib/supabase/admin";
import { decrypt, encrypt } from "@/lib/crypto";
import { env } from "@/lib/env";
import { ConfigurationRequiredError, RetryableError } from "@/lib/errors";

/**
 * A standard mailbox (SMTP to send, IMAP to read), e.g. a Hostinger mailbox on your own domain.
 * The password is stored AES-256-GCM encrypted in integrations.encrypted_secret and never sent to the browser.
 */
export type MailboxConfig = {
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  imap_host: string;
  imap_port: number;
  imap_secure: boolean;
  username: string;
};

export const HOSTINGER_DEFAULTS = { smtp_host: "smtp.hostinger.com", smtp_port: 465, smtp_secure: true, imap_host: "imap.hostinger.com", imap_port: 993, imap_secure: true };

const TIMEOUT_MS = 20_000;

export function encryptPassword(password: string) {
  return encrypt(JSON.stringify({ password }), env().ENCRYPTION_KEY);
}

async function load(integrationId: string) {
  const i = must(await db().from("integrations").select("id, provider, account_email, encrypted_secret, config, sync_state, status").eq("id", integrationId).single(), "mailbox");
  if (i.provider !== "mailbox") throw new Error("Not a mailbox integration");
  if (!i.encrypted_secret) throw new ConfigurationRequiredError("mailbox", "Mailbox password is missing. Re-enter it on the Integrations page.");
  const { password } = JSON.parse(decrypt(i.encrypted_secret, env().ENCRYPTION_KEY)) as { password: string };
  return { integ: i, cfg: i.config as MailboxConfig, password };
}

function transport(cfg: MailboxConfig, password: string) {
  return nodemailer.createTransport({
    host: cfg.smtp_host, port: cfg.smtp_port, secure: cfg.smtp_secure, requireTLS: !cfg.smtp_secure && cfg.smtp_port === 587,
    auth: { user: cfg.username, pass: password },
    connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: 60_000,
  });
}

function imapClient(cfg: MailboxConfig, password: string) {
  return new ImapFlow({
    host: cfg.imap_host, port: cfg.imap_port, secure: cfg.imap_secure,
    auth: { user: cfg.username, pass: password },
    logger: false, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: 60_000,
  });
}

type SmtpError = Error & { code?: string; command?: string; responseCode?: number };

/**
 * Sorts SMTP failures into: sign-in problem (owner must fix), "server did not take it" (safe to retry),
 * and everything else (unknown outcome or permanent rejection: never auto-retried, to avoid duplicates).
 */
export function classifySmtpError(e: unknown): Error {
  const err = e as SmtpError;
  const msg = `SMTP: ${err?.message ?? String(e)}`;
  if (err?.code === "EAUTH" || err?.responseCode === 535) return new ConfigurationRequiredError("mailbox", `${msg}. Check the mailbox password on the Integrations page.`);
  if (["ECONNECTION", "EDNS", "ECONNREFUSED", "ENOTFOUND"].includes(err?.code ?? "") || err?.command === "CONN") return new RetryableError(msg, 300);
  if (err?.responseCode && err.responseCode >= 400 && err.responseCode < 500) return new RetryableError(msg, 900);
  return err instanceof Error ? err : new Error(msg);
}

async function markBroken(integrationId: string, e: Error) {
  if (e instanceof ConfigurationRequiredError) {
    await db().from("integrations").update({ status: "error", last_error: e.message.slice(0, 500) }).eq("id", integrationId);
  }
}

/** Checks SMTP and IMAP sign-in. Throws with a readable message on failure. */
export async function verifyMailbox(cfg: MailboxConfig, password: string) {
  const t = transport(cfg, password);
  try {
    await t.verify();
  } catch (e) {
    throw new Error(`Could not sign in to the outgoing server (${cfg.smtp_host}:${cfg.smtp_port}): ${(e as Error).message}`);
  } finally {
    t.close();
  }
  const c = imapClient(cfg, password);
  try {
    await c.connect();
    const status = await c.status("INBOX", { messages: true });
    return { inboxMessages: status ? status.messages ?? 0 : 0 };
  } catch (e) {
    throw new Error(`Could not sign in to the incoming server (${cfg.imap_host}:${cfg.imap_port}): ${(e as Error).message}`);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

/**
 * Sends a ready-built RFC 5322 message (base64url, as built by buildMime).
 * The "thread id" for a mailbox is the Message-ID of the first email in the conversation.
 */
export async function sendViaMailbox(integrationId: string, rawB64url: string, envelope: { from: string; to: string }, messageId: string, threadRootId: string | null) {
  const { cfg, password } = await load(integrationId);
  const raw = Buffer.from(rawB64url, "base64url");
  const t = transport(cfg, password);
  try {
    await t.sendMail({ envelope, raw });
  } catch (e) {
    const err = classifySmtpError(e);
    await markBroken(integrationId, err);
    throw err;
  } finally {
    t.close();
  }
  // Best effort: keep a copy in the mailbox's Sent folder so it shows in webmail.
  await appendToSent(cfg, password, raw).catch(() => undefined);
  return { id: messageId, threadId: threadRootId ?? messageId };
}

async function appendToSent(cfg: MailboxConfig, password: string, raw: Buffer) {
  const c = imapClient(cfg, password);
  try {
    await c.connect();
    const boxes = await c.list();
    const sent = boxes.find((b) => b.specialUse === "\\Sent") ?? boxes.find((b) => /^(inbox[./])?sent( items| messages)?$/i.test(b.path));
    if (sent) await c.append(sent.path, raw, ["\\Seen"]);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

export type InboundMail = {
  id: string;                 // unique per mailbox (Message-ID, or uid fallback)
  threadKey: string | null;   // provider thread id when known (Gmail); null for IMAP
  references: string[];       // In-Reply-To + References Message-IDs
  messageId: string | null;
  from: { email: string | null; name: string | null };
  subject: string | null;
  text: string;
  snippet: string;
  deliveryStatus: string | null;
  failedRecipients: string | null;
  autoSubmitted: string | null;
  precedence: string | null;
  receivedAt: string;
};

function firstAddress(a: AddressObject | AddressObject[] | undefined) {
  const v = Array.isArray(a) ? a[0] : a;
  const x = v?.value?.[0];
  return { email: x?.address?.toLowerCase() ?? null, name: x?.name || null };
}

const hdr = (p: ParsedMail, name: string) => {
  const v = p.headers.get(name.toLowerCase());
  return v == null ? null : typeof v === "string" ? v : JSON.stringify(v);
};

/** Turns a raw RFC 5322 message into the shape the inbox pipeline stores. */
export async function parseRaw(source: Buffer, fallbackId: string, fallbackDate?: Date): Promise<InboundMail> {
  const p = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
  const refs = [p.inReplyTo, ...(Array.isArray(p.references) ? p.references : p.references ? [p.references] : [])]
    .filter((x): x is string => Boolean(x))
    .flatMap((x) => x.match(/<[^>]+>/g) ?? [x]);
  const text = (p.text ?? (typeof p.html === "string" ? p.html.replace(/<[^>]+>/g, " ") : "")).trim();
  const ds = p.attachments.find((a) => /message\/delivery-status/i.test(a.contentType));
  return {
    id: p.messageId ?? fallbackId,
    threadKey: null,
    references: [...new Set(refs)],
    messageId: p.messageId ?? null,
    from: firstAddress(p.from),
    subject: p.subject ?? null,
    text,
    snippet: text.replace(/\s+/g, " ").slice(0, 300),
    deliveryStatus: ds ? ds.content.toString("utf8") : null,
    failedRecipients: hdr(p, "x-failed-recipients"),
    autoSubmitted: hdr(p, "auto-submitted"),
    precedence: hdr(p, "precedence"),
    receivedAt: (p.date ?? fallbackDate ?? new Date()).toISOString(),
  };
}

/**
 * Reads new INBOX messages since the last seen UID (first run: the last 3 days).
 * Returns parsed messages plus the sync state to save once they are stored.
 */
export async function fetchNewMail(integrationId: string, maxMessages = 100) {
  const { integ, cfg, password } = await load(integrationId);
  const state = (integ.sync_state ?? {}) as { uidvalidity?: string; last_uid?: number };
  const c = imapClient(cfg, password);
  const out: InboundMail[] = [];
  let lastUid = state.last_uid ?? 0;
  let uidvalidity = state.uidvalidity;
  try {
    await c.connect();
  } catch (e) {
    const err = e as Error & { authenticationFailed?: boolean };
    const wrapped = err.authenticationFailed
      ? new ConfigurationRequiredError("mailbox", `IMAP sign-in failed: ${err.message}. Check the mailbox password on the Integrations page.`)
      : new RetryableError(`IMAP: ${err.message}`, 300);
    await markBroken(integrationId, wrapped);
    throw wrapped;
  }
  const lock = await c.getMailboxLock("INBOX");
  try {
    const box = c.mailbox;
    const currentValidity = box && typeof box === "object" ? String(box.uidValidity) : undefined;
    let uids: number[];
    if (!uidvalidity || uidvalidity !== currentValidity || !lastUid) {
      uids = (await c.search({ since: new Date(Date.now() - 3 * 86400_000) }, { uid: true })) || [];
      uidvalidity = currentValidity;
    } else {
      uids = ((await c.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || []).filter((u) => u > lastUid);
    }
    uids.sort((a, b) => a - b);
    for (const uid of uids.slice(0, maxMessages)) {
      const msg = await c.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
      if (msg && msg.source) {
        const internal = msg.internalDate ? new Date(msg.internalDate) : undefined;
        out.push(await parseRaw(msg.source, `imap:${currentValidity}:${uid}`, internal));
      }
      lastUid = Math.max(lastUid, uid);
    }
  } finally {
    lock.release();
    await c.logout().catch(() => undefined);
  }
  return { messages: out, nextState: { ...state, uidvalidity, last_uid: lastUid } };
}
