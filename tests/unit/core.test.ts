import { describe, expect, it } from "vitest";
import { scoreLead, type ScoreInput } from "@/lib/scoring";
import { domainFromUrl, extractEmails, isGenericEmail, isValidEmailSyntax, normalizeCompanyName, normalizeWebsite, splitName } from "@/lib/normalize";
import { createSignedToken, decrypt, encrypt, verifySignedToken, safeEqual } from "@/lib/crypto";
import { buildMime, composeBody } from "@/lib/email/mime";
import { zonedToUtc } from "@/lib/utils";

const KEY = "k".repeat(40);

describe("crypto", () => {
  it("round-trips AES-GCM and rejects tampering", () => {
    const sealed = encrypt('{"refresh_token":"abc"}', KEY);
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(decrypt(sealed, KEY)).toBe('{"refresh_token":"abc"}');
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decrypt(parts.join("."), KEY)).toThrow();
    expect(() => decrypt(sealed, "x".repeat(40))).toThrow();
  });
  it("signed tokens verify, expire and reject forgery", () => {
    const t = createSignedToken({ e: "a@b.com" }, KEY, 60);
    expect(verifySignedToken<{ e: string }>(t, KEY)?.e).toBe("a@b.com");
    expect(verifySignedToken(t, "y".repeat(40))).toBeNull();
    expect(verifySignedToken(createSignedToken({ e: "x" }, KEY, -1), KEY)).toBeNull();
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
  });
});

describe("normalize", () => {
  it("normalises company names and domains for dedupe", () => {
    expect(normalizeCompanyName("The Acme Widgets Ltd.")).toBe(normalizeCompanyName("ACME WIDGETS LIMITED"));
    expect(domainFromUrl("https://www.Example.co.uk/about")).toBe("example.co.uk");
    expect(domainFromUrl("https://facebook.com/acme")).toBeNull();
    expect(normalizeWebsite("example.com")).toMatch(/^https?:\/\/example\.com/);
  });
  it("handles emails without inventing any", () => {
    expect(extractEmails("Contact info@acme.co.uk or jane.doe@acme.co.uk. Image: logo@2x.png")).toEqual(expect.arrayContaining(["info@acme.co.uk", "jane.doe@acme.co.uk"]));
    expect(extractEmails("logo@2x.png")).toEqual([]);
    expect(isGenericEmail("info@acme.com")).toBe(true);
    expect(isGenericEmail("jane@acme.com")).toBe(false);
    expect(isValidEmailSyntax("not-an-email")).toBe(false);
  });
  it("splits Companies House style names", () => {
    expect(splitName("SMITH, John Andrew")).toMatchObject({ first: "John", last: "Smith" });
    expect(splitName("Jane Doe").first).toBe("Jane");
  });
});

const baseInput: ScoreInput = {
  company: { name: "Bella Pasta", industry: "restaurant", description: "Italian restaurant", city: "London", country: "GB", company_size: null, employee_count: 12, website: "https://bella.example", registry_status: "active", sic_codes: ["56101"], osm_category: "restaurant", website_crawled: true },
  segment: { industry: "Restaurants", geography: "London, UK", company_size: "small", decision_maker_titles: ["Owner"], search_keywords: ["restaurant"], sic_codes: ["56101"], osm_values: ["restaurant"] },
  targetCountries: ["GB"],
  decisionMaker: { title: "Owner" },
  contact: { type: "email", is_generic: false, verification_status: "valid" },
  research: { researched: true, evidencedOpportunities: 2, sufficient: true },
};

describe("lead scoring", () => {
  it("is deterministic, bounded, and explains every factor", () => {
    const a = scoreLead(baseInput);
    expect(scoreLead(baseInput)).toEqual(a);
    expect(a.total).toBeGreaterThanOrEqual(0);
    expect(a.total).toBeLessThanOrEqual(100);
    expect(a.breakdown.reduce((s, f) => s + f.max, 0)).toBe(100);
    expect(a.total).toBe(a.breakdown.reduce((s, f) => s + f.score, 0));
    for (const f of a.breakdown) expect(f.reason.length).toBeGreaterThan(5);
  });
  it("marks demand as inferred, not fact", () => {
    const f = scoreLead(baseInput).breakdown.find((x) => x.factor.startsWith("Evidence"));
    expect(f?.inferred).toBe(true);
    expect(f?.reason).toMatch(/inference/i);
  });
  it("scores weaker leads lower", () => {
    const weak = scoreLead({ ...baseInput, segment: null, decisionMaker: null, contact: null, research: null, company: { ...baseInput.company, website: null, sic_codes: [], osm_category: null, website_crawled: false } });
    expect(weak.total).toBeLessThan(scoreLead(baseInput).total);
  });
});

describe("email building", () => {
  it("blocks header injection and adds one-click unsubscribe", () => {
    expect(() => buildMime({ from: "a@b.com", to: "x@y.com\r\nBcc: evil@z.com", subject: "Hi", text: "t" })).toThrow(/injection/);
    const { raw, messageId } = buildMime({ from: "a@b.com", fromName: "Ann", to: "x@y.com", subject: "Héllo", text: "Body", listUnsubscribeUrl: "https://app/u?t=1" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("List-Unsubscribe: <https://app/u?t=1>");
    expect(decoded).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(decoded).toContain("=?UTF-8?B?");
    expect(decoded).toContain(`Message-ID: ${messageId}`);
  });
  it("adds postal address and unsubscribe footer", () => {
    const b = composeBody({ body: "Hello", businessName: "Tfix", postalAddress: "1 High St, London", unsubscribeUrl: "https://u" });
    expect(b).toContain("Tfix, 1 High St, London");
    expect(b).toContain("https://u");
  });
});

describe("time zones", () => {
  it("converts business wall-clock time to UTC across DST", () => {
    expect(zonedToUtc("2026-01-15T10:00", "Europe/London").toISOString()).toBe("2026-01-15T10:00:00.000Z");
    expect(zonedToUtc("2026-07-15T10:00", "Europe/London").toISOString()).toBe("2026-07-15T09:00:00.000Z");
    expect(zonedToUtc("2026-07-15T10:00", "Asia/Karachi").toISOString()).toBe("2026-07-15T05:00:00.000Z");
  });
});
