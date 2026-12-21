/** Deterministic normalisation used for deduplication (no AI). */

const COMPANY_SUFFIXES = /\b(limited|ltd|llp|plc|llc|inc|incorporated|corp|corporation|co|company|gmbh|sarl|bv|pty|lp)\b\.?/g;

export function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(COMPANY_SUFFIXES, " ")
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const SOCIAL_OR_DIRECTORY = [
  "facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "tiktok.com", "youtube.com",
  "yelp.com", "tripadvisor.com", "tripadvisor.co.uk", "google.com", "goo.gl", "maps.app.goo.gl",
  "wix.com", "wixsite.com", "squarespace.com", "just-eat.co.uk", "deliveroo.co.uk", "ubereats.com",
  "opentable.com", "opentable.co.uk", "bit.ly", "linktr.ee", "yell.com",
];

/** Returns a bare registrable-ish host (no www), or null when the URL is not a company site. */
export function domainFromUrl(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = input.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const host = new URL(s).hostname.toLowerCase().replace(/^www\./, "");
    if (!host.includes(".")) return null;
    if (SOCIAL_OR_DIRECTORY.some((d) => host === d || host.endsWith(`.${d}`))) return null;
    return host;
  } catch {
    return null;
  }
}

export function normalizeWebsite(input: string | null | undefined): string | null {
  const d = domainFromUrl(input);
  if (!d || !input) return null;
  const s = /^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.hostname.toLowerCase()}`;
  } catch {
    return null;
  }
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,24}/gi;
const ASSET_EXT = /\.(png|jpe?g|gif|webp|svg|css|js)$/i;

export function extractEmails(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(EMAIL_RE)) {
    const e = m[0].toLowerCase().replace(/^mailto:/, "").replace(/[.,;:]+$/, "");
    if (ASSET_EXT.test(e)) continue;
    if (/(example|sentry|wixpress|domain)\.(com|io)$/.test(e)) continue;
    if (e.includes("..")) continue;
    found.add(e);
  }
  return [...found];
}

const PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}/g;

export function extractPhones(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length >= 9 && digits.length <= 15) out.add(m[0].trim());
  }
  return [...out].slice(0, 10);
}

const GENERIC_LOCAL = /^(info|hello|contact|enquiries|enquiry|inquiries|admin|office|sales|support|team|mail|bookings|booking|reservations|accounts|help|reception|general|studio|shop|orders)$/;

export function isGenericEmail(email: string): boolean {
  return GENERIC_LOCAL.test(email.split("@")[0] ?? "");
}

export function isValidEmailSyntax(email: string): boolean {
  return /^[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,24}$/i.test(email) && email.length <= 254;
}

export function emailDomain(email: string): string {
  return (email.split("@")[1] ?? "").toLowerCase();
}

/** "SMITH, John Andrew" (Companies House) or "John Smith" → parts. */
export function splitName(full: string): { first: string; last: string; display: string } {
  const clean = full.replace(/\s+/g, " ").trim();
  if (clean.includes(",")) {
    const [last, rest] = clean.split(",", 2).map((s) => s.trim());
    const first = (rest ?? "").split(" ")[0] ?? "";
    const display = titleCase(`${rest ?? ""} ${last}`.trim());
    return { first: titleCase(first), last: titleCase(last), display };
  }
  const parts = clean.split(" ");
  const first = parts[0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1] : "";
  return { first, last, display: clean };
}

export function titleCase(s: string): string {
  return s.toLowerCase().replace(/\b([a-z])([a-z'’-]*)/g, (_, a: string, b: string) => a.toUpperCase() + b);
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "business";
}
