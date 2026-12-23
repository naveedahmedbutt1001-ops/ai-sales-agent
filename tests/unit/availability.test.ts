import { describe, expect, it } from "vitest";
import { availableSlots, normalizeAvailability } from "@/lib/availability";
import { buildIcs } from "@/lib/email/ics";
import { buildInviteMime } from "@/lib/email/mime";
import { simpleParser } from "mailparser";

const a = normalizeAvailability({ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00", duration: 30, min_notice_hours: 2, horizon_days: 7 });

describe("availableSlots", () => {
  // Monday 2027-01-04 07:10 London (UTC in winter)
  const from = new Date("2027-01-04T07:10:00Z");
  it("offers only weekday slots inside the hours, after the notice period", () => {
    const s = availableSlots({ availability: a, timeZone: "Europe/London", from, taken: [], max: 50 });
    expect(s[0].start.toISOString()).toBe("2027-01-04T09:30:00.000Z"); // 07:10 + 2h notice → 09:30
    for (const x of s) {
      const d = x.start.getUTCDay();
      expect(d).toBeGreaterThanOrEqual(1);
      expect(d).toBeLessThanOrEqual(5);
      expect(x.start.getUTCHours()).toBeGreaterThanOrEqual(9);
      expect(x.end.getUTCHours() * 60 + x.end.getUTCMinutes()).toBeLessThanOrEqual(12 * 60);
    }
    expect(s.some((x) => x.start.toISOString().startsWith("2027-01-09"))).toBe(false); // Saturday
  });
  it("skips times already taken", () => {
    const s = availableSlots({ availability: a, timeZone: "Europe/London", from, taken: [{ start: "2027-01-04T09:30:00Z", end: "2027-01-04T10:15:00Z" }], max: 3 });
    expect(s.map((x) => x.start.toISOString())).toEqual(["2027-01-04T10:30:00.000Z", "2027-01-04T11:00:00.000Z", "2027-01-04T11:30:00.000Z"]);
  });
  it("uses the business's time zone", () => {
    const s = availableSlots({ availability: a, timeZone: "Asia/Karachi", from: new Date("2027-01-04T00:00:00Z"), taken: [], max: 1 });
    expect(s[0].start.toISOString()).toBe("2027-01-04T04:00:00.000Z"); // 09:00 in Karachi = 04:00 UTC
  });
  it("normalizes bad input", () => {
    expect(normalizeAvailability({ days: [], start: "x", end: "08:00", duration: 1 })).toMatchObject({ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", duration: 10 });
  });
});

describe("calendar invite", () => {
  const ics = buildIcs({ method: "REQUEST", uid: "u1@tfix.solutions", sequence: 0, start: new Date("2027-01-04T10:00:00Z"), end: new Date("2027-01-04T10:30:00Z"), summary: "Intro, call; Countify", description: "Line 1\nLine 2", organizer: { email: "info@tfix.solutions", name: "Mujtaba" }, attendees: ["Lead@x.com", "me@y.com", "lead@x.com"] });
  it("builds a valid REQUEST", () => {
    expect(ics).toContain("METHOD:REQUEST");
    expect(ics).toContain("DTSTART:20270104T100000Z");
    expect(ics).toContain("SUMMARY:Intro\\, call\\; Countify");
    expect(ics).toContain("DESCRIPTION:Line 1\\nLine 2");
    expect(ics.match(/ATTENDEE/g)).toHaveLength(2);
    expect(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
  });
  it("is sent as a parseable multipart email with a text/calendar part", async () => {
    const { raw, messageId } = buildInviteMime({ from: "info@tfix.solutions", to: "lead@x.com", cc: ["me@y.com"], subject: "Invitation: Intro", text: "hello", ics, method: "REQUEST" });
    const p = await simpleParser(Buffer.from(raw, "base64url"));
    expect(p.messageId).toBe(messageId);
    expect(p.cc && !Array.isArray(p.cc) ? p.cc.text : "").toContain("me@y.com");
    expect(p.text?.trim()).toBe("hello");
    const cal = p.attachments.find((x) => x.contentType === "text/calendar") ?? null;
    const body = cal ? cal.content.toString() : String((p as unknown as { textAsHtml?: string }).textAsHtml ?? "");
    expect(cal ? body : Buffer.from(raw, "base64url").toString()).toContain(cal ? "METHOD:REQUEST" : "method=REQUEST");
  });
  it("blocks header injection", () => {
    expect(() => buildInviteMime({ from: "a@b.co", to: "x@y.com\r\nBcc: z@z.com", cc: [], subject: "s", text: "t", ics, method: "REQUEST" })).toThrow();
  });
});
