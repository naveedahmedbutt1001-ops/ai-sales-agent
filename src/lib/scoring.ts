/**
 * Deterministic, transparent lead scoring (0-100). No AI involved.
 * "Evidence of potential demand" is an inference from research and is labelled as such.
 */

export const SCORING_VERSION = "v1";

export type ScoreInput = {
  company: {
    name: string; industry: string | null; description: string | null; city: string | null; country: string | null;
    company_size: string | null; employee_count: number | null; website: string | null; registry_status: string | null;
    sic_codes: string[]; osm_category: string | null; website_crawled: boolean;
  };
  segment: {
    industry: string | null; geography: string | null; company_size: string | null; decision_maker_titles: string[];
    search_keywords: string[]; sic_codes: string[]; osm_values: string[];
  } | null;
  targetCountries: string[];
  decisionMaker: { title: string | null } | null;
  contact: { type: "email" | "phone"; is_generic: boolean; verification_status: string } | null;
  research: { researched: boolean; evidencedOpportunities: number; sufficient: boolean } | null;
};

export type ScoreFactor = { factor: string; score: number; max: number; reason: string; inferred?: boolean };

const words = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !["and", "the", "for", "with", "companies", "company", "businesses", "business", "services"].includes(w));

function overlap(a: string[], b: string[]) {
  const sb = new Set(b);
  return a.filter((x) => sb.has(x)).length;
}

const SENIOR = /(owner|founder|co-founder|director|managing|ceo|chief|president|partner|principal|head of|general manager|proprietor|md\b)/i;

function sizeBucket(s: string | null, n: number | null): string | null {
  if (n != null) return n < 10 ? "micro" : n < 50 ? "small" : n < 250 ? "medium" : "large";
  if (!s) return null;
  const t = s.toLowerCase();
  if (/micro|1-9|1-10|sole|independent/.test(t)) return "micro";
  if (/small|10-49|11-50/.test(t)) return "small";
  if (/medium|mid|50-249|51-200/.test(t)) return "medium";
  if (/large|enterprise|250\+|500|1000/.test(t)) return "large";
  return null;
}

export function scoreLead(i: ScoreInput): { total: number; breakdown: ScoreFactor[] } {
  const f: ScoreFactor[] = [];
  const seg = i.segment;

  // Industry fit (25)
  {
    let score = 0;
    let reason = "No ICP segment linked; industry fit unknown";
    if (seg) {
      const sicHit = overlap(i.company.sic_codes, seg.sic_codes) > 0;
      const osmHit = i.company.osm_category ? seg.osm_values.includes(i.company.osm_category.replace(/ /g, "_")) : false;
      const companyWords = words(`${i.company.industry} ${i.company.description} ${i.company.name}`);
      const kw = overlap(companyWords, [...words(seg.industry), ...seg.search_keywords.flatMap(words)]);
      if (sicHit || osmHit) { score = 25; reason = sicHit ? "Registered SIC code matches the segment" : "Map category matches the segment"; }
      else if (kw >= 2) { score = 20; reason = `${kw} industry keywords match the segment`; }
      else if (kw === 1) { score = 12; reason = "One industry keyword matches the segment"; }
      else { score = 4; reason = "No clear industry match in available data"; }
    }
    f.push({ factor: "Industry fit", score, max: 25, reason });
  }

  // Location (15)
  {
    const geo = (seg?.geography ?? "").toLowerCase();
    const city = (i.company.city ?? "").toLowerCase();
    const country = (i.company.country ?? "").toUpperCase();
    let score = 0;
    let reason = "Location unknown";
    if (city && geo && geo.includes(city)) { score = 15; reason = `In ${i.company.city}, inside the target geography`; }
    else if (country && (i.targetCountries.includes(country) || (geo && geo.includes(country.toLowerCase())))) { score = 10; reason = `In a target country (${country})`; }
    else if (city || country) { score = 2; reason = "Outside the stated target geography"; }
    else { score = 5; reason = "Location not recorded"; }
    f.push({ factor: "Location", score, max: 15, reason });
  }

  // Company size (10)
  {
    const have = sizeBucket(i.company.company_size, i.company.employee_count);
    const want = sizeBucket(seg?.company_size ?? null, null);
    let score = 4;
    let reason = "Company size unknown (neutral)";
    if (have && want) { score = have === want ? 10 : 2; reason = have === want ? `Size matches (${have})` : `Size ${have}, segment wants ${want}`; }
    else if (have) { score = 6; reason = `Size ${have}; segment has no size preference`; }
    f.push({ factor: "Company size", score, max: 10, reason });
  }

  // Company fit / data quality (15)
  {
    let score = 0;
    const why: string[] = [];
    if (i.company.registry_status === "active") { score += 5; why.push("active on the official register"); }
    if (i.company.website) { score += 5; why.push("has a website"); }
    if (i.company.website_crawled && (i.company.description ?? "").length > 40) { score += 5; why.push("website content reviewed"); }
    f.push({ factor: "Company fit", score, max: 15, reason: why.length ? why.join(", ") : "Little verified company information" });
  }

  // Decision-maker relevance (15)
  {
    let score = 0;
    let reason = "No named decision-maker";
    const t = i.decisionMaker?.title ?? "";
    if (i.decisionMaker) {
      const titleWords = words(t);
      const target = (seg?.decision_maker_titles ?? []).flatMap(words);
      if (t && overlap(titleWords, target) > 0) { score = 15; reason = `Title "${t}" matches a target role`; }
      else if (SENIOR.test(t)) { score = 12; reason = `Senior role ("${t}")`; }
      else { score = 6; reason = t ? `Named contact with title "${t}"` : "Named contact, title unknown"; }
    }
    f.push({ factor: "Decision-maker relevance", score, max: 15, reason });
  }

  // Evidence of potential demand (10) — inferred
  {
    let score = 0;
    let reason = "Not researched yet";
    if (i.research?.researched) {
      if (i.research.evidencedOpportunities >= 2) { score = 10; reason = `${i.research.evidencedOpportunities} opportunities backed by website evidence`; }
      else if (i.research.evidencedOpportunities === 1) { score = 6; reason = "1 opportunity backed by website evidence"; }
      else { score = i.research.sufficient ? 3 : 1; reason = "No specific evidence of need found"; }
    }
    f.push({ factor: "Evidence of potential demand", score, max: 10, reason: `${reason} (inference, not verified intent)`, inferred: true });
  }

  // Contact information quality (10)
  {
    let score = 0;
    let reason = "No contact details";
    const c = i.contact;
    if (c?.type === "email") {
      const v = c.verification_status;
      if (["invalid", "syntax_invalid", "no_mx"].includes(v)) { score = 0; reason = `Email failed checks (${v})`; }
      else if (v === "valid") { score = c.is_generic ? 7 : 10; reason = `${c.is_generic ? "Generic" : "Personal"} email verified by provider`; }
      else if (v === "mx_found") { score = c.is_generic ? 5 : 7; reason = `${c.is_generic ? "Generic" : "Personal"} email; domain accepts mail (mailbox not verified)`; }
      else if (v === "catch_all" || v === "risky") { score = 4; reason = `Email deliverability uncertain (${v})`; }
      else { score = 3; reason = "Email not yet checked"; }
    } else if (c?.type === "phone") { score = 2; reason = "Phone only"; }
    f.push({ factor: "Contact information quality", score, max: 10, reason });
  }

  const total = Math.max(0, Math.min(100, f.reduce((s, x) => s + x.score, 0)));
  return { total, breakdown: f };
}
