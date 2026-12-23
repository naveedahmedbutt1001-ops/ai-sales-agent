import { beforeEach, describe, expect, it, vi } from "vitest";

// Environment for env(): test values only.
Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key-test", SUPABASE_SERVICE_ROLE_KEY: "service-key-test",
  OWNER_EMAIL: "owner@test.local", APP_URL: "https://sales.example.test", ENCRYPTION_KEY: "x".repeat(40), CRON_SECRET: "y".repeat(30),
  MICROSOFT_CLIENT_ID: "client-id", MICROSOFT_CLIENT_SECRET: "client-secret",
});

// In-memory stand-in for the one integrations row these functions read and write.
const row: Record<string, unknown> = {};
const updates: Record<string, unknown>[] = [];
vi.mock("@/lib/supabase/admin", () => {
  const chain = (op: "select" | "update", patch?: Record<string, unknown>) => {
    const q = {
      select: () => q, eq: () => q,
      single: async () => ({ data: op === "select" ? row : null, error: null }),
      then: (r: (v: unknown) => void) => { if (patch) { updates.push(patch); Object.assign(row, patch); } r({ data: null, error: null }); },
    };
    return q;
  };
  return {
    db: () => ({ from: () => ({ select: () => chain("select"), update: (p: Record<string, unknown>) => chain("update", p) }) }),
    must: <T,>(r: { data: T; error: unknown }) => r.data as NonNullable<T>,
  };
});

const { encrypt, decrypt } = await import("@/lib/crypto");
const graph = await import("@/lib/microsoft/graph");

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, init }); return handler(url, init); }));
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  updates.length = 0;
  Object.assign(row, { account_email: "me@outlook.com", encrypted_secret: encrypt(JSON.stringify({ refresh_token: "r1", access_token: "a1", expires_at: Date.now() + 3600_000 }), process.env.ENCRYPTION_KEY!) });
});

describe("Outlook calendar", () => {
  it("builds a sign-in URL with only calendar scopes and the registered redirect", () => {
    const u = new URL(graph.buildMicrosoftAuthUrl("state123"));
    expect(u.origin + u.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(u.searchParams.get("redirect_uri")).toBe("https://sales.example.test/api/oauth/microsoft/callback");
    expect(u.searchParams.get("scope")).toBe("openid email offline_access User.Read Calendars.ReadWrite");
  });

  it("reads busy times from the calendar view, skips free and cancelled events, follows pages", async () => {
    mockFetch((url) => url.includes("page2")
      ? json({ value: [{ start: { dateTime: "2026-12-24T09:00:00.0000000" }, end: { dateTime: "2026-12-24T09:30:00.0000000" }, showAs: "tentative" }] })
      : json({ value: [
          { start: { dateTime: "2026-12-23T10:00:00.0000000" }, end: { dateTime: "2026-12-23T11:00:00.0000000" }, showAs: "busy" },
          { start: { dateTime: "2026-12-23T12:00:00.0000000" }, end: { dateTime: "2026-12-23T13:00:00.0000000" }, showAs: "free" },
          { start: { dateTime: "2026-12-23T14:00:00.0000000" }, end: { dateTime: "2026-12-23T15:00:00.0000000" }, showAs: "busy", isCancelled: true },
        ], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendarView?page2=1" }));
    const busy = await graph.outlookBusy("i1", new Date("2026-12-23T00:00:00Z"), new Date("2026-12-30T00:00:00Z"));
    expect(busy).toEqual([
      { start: "2026-12-23T10:00:00.000Z", end: "2026-12-23T11:00:00.000Z" },
      { start: "2026-12-24T09:00:00.000Z", end: "2026-12-24T09:30:00.000Z" },
    ]);
    expect(calls[0].url).toContain("/me/calendarView?startDateTime=2026-12-23T00%3A00%3A00.000Z");
    expect((calls[0].init?.headers as Record<string, string>).Prefer).toBe('outlook.timezone="UTC"');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer a1");
  });

  it("books an event with the attendee, and falls back to no meeting link when the account cannot make one", async () => {
    let n = 0;
    mockFetch(() => (++n === 1 ? json({ error: { code: "ErrorInvalidRequest", message: "online meeting not supported" } }, 400) : json({ id: "ev1", webLink: "https://outlook.live.com/ev1", onlineMeeting: null }, 201)));
    const r = await graph.outlookCreateEvent("i1", { summary: "Intro call", start: new Date("2026-12-28T10:00:00Z"), end: new Date("2026-12-28T10:30:00Z"), timeZone: "Asia/Karachi", attendeeEmail: "lead@example.com", extraAttendees: ["sales@countify.test", "lead@example.com"], requestId: "req-1" });
    expect(r).toEqual({ id: "ev1", htmlLink: "https://outlook.live.com/ev1", meetLink: null });
    const first = JSON.parse(String(calls[0].init?.body));
    const second = JSON.parse(String(calls[1].init?.body));
    expect(first.attendees.map((a: { emailAddress: { address: string } }) => a.emailAddress.address)).toEqual(["lead@example.com", "sales@countify.test"]);
    expect(first.start).toEqual({ dateTime: "2026-12-28T10:00:00.000", timeZone: "UTC" });
    expect(first.isOnlineMeeting).toBe(true);
    expect(second.isOnlineMeeting).toBe(false);
    expect(second.transactionId).toBe("req-1");
  });

  it("refreshes an expired token and stores Microsoft's new refresh token encrypted", async () => {
    row.encrypted_secret = encrypt(JSON.stringify({ refresh_token: "r1", access_token: "old", expires_at: Date.now() - 1000 }), process.env.ENCRYPTION_KEY!);
    mockFetch((url) => url.includes("/token") ? json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }) : json({ value: [] }));
    await graph.outlookBusy("i1", new Date(), new Date(Date.now() + 86400_000));
    expect(String(calls[0].init?.body)).toContain("grant_type=refresh_token");
    expect((calls[1].init?.headers as Record<string, string>).Authorization).toBe("Bearer a2");
    const saved = JSON.parse(decrypt(String(updates[0].encrypted_secret), process.env.ENCRYPTION_KEY!));
    expect(saved.refresh_token).toBe("r2");
  });

  it("marks the connection broken when Microsoft rejects the sign-in", async () => {
    mockFetch(() => json({ error: { code: "InvalidAuthenticationToken", message: "expired" } }, 401));
    await expect(graph.outlookBusy("i1", new Date(), new Date())).rejects.toThrow(/Reconnect Outlook Calendar/);
    expect(updates.some((u) => u.status === "error")).toBe(true);
  });
});
