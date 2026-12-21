import { describe, expect, it } from "vitest";
import { ruleClassify } from "@/lib/jobs/handlers/inbox";
import { inSendWindow, nextWindowOpen, localMidnightUtc } from "@/lib/jobs/handlers/sending";
import { suggestSlots } from "@/lib/google/calendar";

describe("reply rules", () => {
  it("detects bounces, out-of-office and unsubscribes deterministically", () => {
    expect(ruleClassify({ from: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)", text: "" })?.category).toBe("bounce");
    expect(ruleClassify({ from: "a@b.com", subject: "Automatic reply: Hello", text: "I am away" })?.category).toBe("out_of_office");
    expect(ruleClassify({ from: "a@b.com", subject: "Re: Hello", text: "Please remove me from your list." })?.category).toBe("unsubscribe");
  });
  it("leaves genuine replies for the AI classifier", () => {
    expect(ruleClassify({ from: "a@b.com", subject: "Re: Hello", text: "Sounds interesting, what does it cost?" })).toBeNull();
  });
});

const win = { send_days: [1, 2, 3, 4, 5], send_window_start: "09:00", send_window_end: "17:00", timezone: "Europe/London", start_date: null, end_date: null };

describe("sending window", () => {
  it("respects days, hours and time zone", () => {
    expect(inSendWindow(win, new Date("2026-12-21T10:00:00Z"))).toBe(true);   // Monday 10:00 London
    expect(inSendWindow(win, new Date("2026-12-21T17:30:00Z"))).toBe(false);  // after hours
    expect(inSendWindow(win, new Date("2026-12-26T10:00:00Z"))).toBe(false);  // Saturday
    expect(inSendWindow({ ...win, timezone: "Asia/Karachi" }, new Date("2026-12-21T10:00:00Z"))).toBe(true); // 15:00 PKT
    expect(inSendWindow({ ...win, start_date: "2026-12-22" }, new Date("2026-12-21T10:00:00Z"))).toBe(false);
  });
  it("finds the next opening", () => {
    const n = nextWindowOpen(win, new Date("2026-12-25T18:00:00Z")); // Friday evening
    expect(n.toISOString()).toBe("2026-12-28T09:00:00.000Z");
  });
  it("computes local midnight", () => {
    expect(localMidnightUtc(new Date("2026-07-15T12:34:00Z"), "Europe/London").toISOString()).toBe("2026-07-14T23:00:00.000Z");
  });
});

describe("calendar slots", () => {
  it("avoids busy periods, weekends and out-of-hours", () => {
    const from = new Date("2026-12-21T06:00:00Z"); // Monday
    const slots = suggestSlots({ busy: [{ start: "2026-12-21T09:00:00Z", end: "2026-12-21T12:00:00Z" }], from, days: 7, timeZone: "Europe/London", durationMinutes: 30, max: 50 });
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) {
      expect(s.start >= new Date("2026-12-21T12:00:00Z") || s.end <= new Date("2026-12-21T09:00:00Z")).toBe(true);
      expect([0, 6]).not.toContain(s.start.getUTCDay());
      expect(s.start.getUTCHours()).toBeGreaterThanOrEqual(9);
      expect(s.end.getUTCHours() * 60 + s.end.getUTCMinutes()).toBeLessThanOrEqual(17 * 60);
    }
  });
});
