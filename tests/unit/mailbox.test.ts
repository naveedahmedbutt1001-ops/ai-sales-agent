import { describe, expect, it, afterAll, beforeAll } from "vitest";
import { SMTPServer } from "smtp-server";
import type { AddressInfo } from "node:net";
import nodemailer from "nodemailer";
import { effectiveDailyCap, pickSender } from "@/lib/email/caps";
import { classifySmtpError, parseRaw } from "@/lib/email/mailbox";
import { buildMime } from "@/lib/email/mime";
import { ConfigurationRequiredError, RetryableError } from "@/lib/errors";

describe("warm-up cap", () => {
  const day = 86400_000;
  const started = new Date("2026-12-01T09:00:00Z");
  const s = (cap: number, warmup?: object) => ({ daily_send_cap: cap, config: warmup ? { warmup } : {} });

  it("uses the full cap when warm-up is off", () => {
    expect(effectiveDailyCap(s(40))).toBe(40);
    expect(effectiveDailyCap(s(40, { enabled: false, start: 5, increment: 2, started_at: started.toISOString() }))).toBe(40);
  });
  it("ramps by the increment per whole day and stops at the cap", () => {
    const w = { enabled: true, start: 5, increment: 3, started_at: started.toISOString() };
    expect(effectiveDailyCap(s(30, w), new Date(started.getTime() + 1000))).toBe(5);
    expect(effectiveDailyCap(s(30, w), new Date(started.getTime() + 2 * day + 1000))).toBe(11);
    expect(effectiveDailyCap(s(30, w), new Date(started.getTime() + 40 * day))).toBe(30);
  });
  it("defaults to 30 when no cap is set", () => {
    expect(effectiveDailyCap({ daily_send_cap: null })).toBe(30);
  });
});

describe("sender rotation", () => {
  it("alternates across mailboxes by share of cap left", () => {
    const room = new Map([["a", { left: 30, cap: 30 }], ["b", { left: 2, cap: 2 }]]);
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) { const id = pickSender(room)!; picks.push(id); room.get(id)!.left--; }
    expect(picks).toEqual(["a", "b", "a", "a"]);
  });
  it("returns null when every mailbox is full", () => {
    expect(pickSender(new Map([["a", { left: 0, cap: 5 }], ["b", { left: -1, cap: 5 }]]))).toBeNull();
  });
});

describe("SMTP error handling", () => {
  it("treats a rejected password as a configuration problem", () => {
    expect(classifySmtpError(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 }))).toBeInstanceOf(ConfigurationRequiredError);
  });
  it("retries when the server could not be reached or deferred the message", () => {
    expect(classifySmtpError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNECTION", command: "CONN" }))).toBeInstanceOf(RetryableError);
    expect(classifySmtpError(Object.assign(new Error("try later"), { code: "EENVELOPE", responseCode: 451 }))).toBeInstanceOf(RetryableError);
  });
  it("does not auto-retry a permanent rejection or an unknown outcome", () => {
    const perm = classifySmtpError(Object.assign(new Error("mailbox unavailable"), { code: "EENVELOPE", responseCode: 550 }));
    expect(perm).not.toBeInstanceOf(RetryableError);
    expect(perm).not.toBeInstanceOf(ConfigurationRequiredError);
    const mid = classifySmtpError(Object.assign(new Error("socket closed"), { code: "ESOCKET", command: "DATA" }));
    expect(mid).not.toBeInstanceOf(RetryableError);
  });
});

describe("parsing inbound mail", () => {
  it("reads reply headers so the reply can be matched to our thread", async () => {
    const raw = Buffer.from([
      "From: Jane Doe <jane@example.org>", "To: info@tfix.solutions", "Subject: Re: Quick question",
      "Message-ID: <reply-1@example.org>", "In-Reply-To: <abc@tfix.solutions>", "References: <root@tfix.solutions> <abc@tfix.solutions>",
      "Date: Tue, 22 Dec 2026 10:00:00 +0000", "Content-Type: text/plain; charset=utf-8", "", "Sounds good, call me Thursday.", "",
      "On Mon, someone wrote:", "> old text",
    ].join("\r\n"));
    const m = await parseRaw(raw, "imap:1:7");
    expect(m.id).toBe("<reply-1@example.org>");
    expect(m.from.email).toBe("jane@example.org");
    expect(m.references).toEqual(["<abc@tfix.solutions>", "<root@tfix.solutions>"]);
    expect(m.text).toContain("Sounds good");
    expect(m.receivedAt).toBe("2026-12-22T10:00:00.000Z");
  });

  it("falls back to the IMAP uid when a message has no Message-ID, and reads bounce headers", async () => {
    const raw = Buffer.from([
      "From: Mail Delivery System <mailer-daemon@mx.example.net>", "To: info@tfix.solutions", "Subject: Undeliverable: Hello",
      "X-Failed-Recipients: nobody@example.com", "Auto-Submitted: auto-replied", "Content-Type: text/plain", "", "Delivery failed.",
    ].join("\r\n"));
    const m = await parseRaw(raw, "imap:9:42");
    expect(m.id).toBe("imap:9:42");
    expect(m.failedRecipients).toBe("nobody@example.com");
    expect(m.autoSubmitted).toBe("auto-replied");
  });
});

describe("sending through an SMTP server (local test server, no real mail)", () => {
  let server: SMTPServer;
  let port = 0;
  const received: { from: string; to: string[]; data: Buffer }[] = [];

  beforeAll(async () => {
    server = new SMTPServer({
      authOptional: false, disabledCommands: ["STARTTLS"], allowInsecureAuth: true, logger: false,
      onAuth(auth, _s, cb) { return auth.username === "info@test.local" && auth.password === "right" ? cb(null, { user: "ok" }) : cb(new Error("Invalid login")); },
      onData(stream, session, cb) {
        const chunks: Buffer[] = [];
        stream.on("data", (c: Buffer) => chunks.push(c));
        stream.on("end", () => { received.push({ from: String(session.envelope.mailFrom && session.envelope.mailFrom.address), to: session.envelope.rcptTo.map((r) => r.address), data: Buffer.concat(chunks) }); cb(); });
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const t = (pass: string) => nodemailer.createTransport({ host: "127.0.0.1", port, secure: false, ignoreTLS: true, auth: { user: "info@test.local", pass } });

  it("rejects a wrong password with EAUTH (shown to the owner as a sign-in problem)", async () => {
    const err = await t("wrong").verify().catch((e) => e);
    expect(classifySmtpError(err)).toBeInstanceOf(ConfigurationRequiredError);
  });

  it("delivers the exact message we built, with threading and unsubscribe headers", async () => {
    const { raw, messageId } = buildMime({
      from: "info@test.local", fromName: "Tfix", to: "lead@example.com", subject: "Re: Hello",
      text: "Following up.", inReplyTo: "<first@test.local>", references: "<first@test.local>",
      listUnsubscribeUrl: "https://sales.example/api/unsubscribe?t=x", listUnsubscribeMailto: "mailto:info@test.local?subject=unsubscribe",
    });
    await t("right").sendMail({ envelope: { from: "info@test.local", to: "lead@example.com" }, raw: Buffer.from(raw, "base64url") });
    expect(received).toHaveLength(1);
    expect(received[0].to).toEqual(["lead@example.com"]);
    const parsed = await parseRaw(received[0].data, "x");
    expect(parsed.messageId).toBe(messageId);
    expect(parsed.references).toEqual(["<first@test.local>"]);
    expect(received[0].data.toString()).toMatch(/List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
    expect(parsed.text).toBe("Following up.");
  });
});
