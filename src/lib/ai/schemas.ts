import { z } from "zod";

/** Structured-output schemas. Every factual claim carries the URL it came from. */

const evidenceUrl = z.string().nullable().describe("URL of the page that supports this, copied exactly from the provided sources; null if none");

export const BusinessIntelSchema = z.object({
  summary: z.string(),
  offerings: z.array(z.object({ name: z.string(), description: z.string(), evidence_url: evidenceUrl })),
  target_customers: z.array(z.object({ segment: z.string(), why: z.string(), evidence_url: evidenceUrl })),
  customer_problems: z.array(z.object({ problem: z.string(), evidence_url: evidenceUrl })),
  unique_selling_points: z.array(z.object({ point: z.string(), evidence_url: evidenceUrl })),
  pricing_observations: z.array(z.object({ observation: z.string(), evidence_url: evidenceUrl })),
  case_studies: z.array(z.object({ title: z.string(), client_type: z.string().nullable(), outcome: z.string().nullable(), evidence_url: evidenceUrl })),
  potential_markets: z.array(z.object({ market: z.string(), rationale: z.string() })),
  brand_voice_observed: z.string().nullable(),
  gaps_and_unknowns: z.array(z.string()).describe("Things the website did not say that a salesperson would need"),
});
export type BusinessIntel = z.infer<typeof BusinessIntelSchema>;

export const CompetitorResearchSchema = z.object({
  competitors: z.array(z.object({
    name: z.string(),
    website: z.string().nullable(),
    positioning: z.string(),
    strengths: z.array(z.string()),
    weaknesses: z.array(z.string()),
    evidence_url: evidenceUrl,
  })),
  market_notes: z.string(),
});

export const IcpSchema = z.object({
  segments: z.array(z.object({
    name: z.string(),
    industry: z.string(),
    company_type: z.string(),
    geography: z.string(),
    company_size: z.string(),
    decision_maker_titles: z.array(z.string()),
    business_needs: z.array(z.string()),
    suitability_score: z.number().describe("0-100"),
    rationale: z.string(),
    evidence: z.array(z.object({ claim: z.string(), source_url: evidenceUrl })),
    search_keywords: z.array(z.string()),
    uk_sic_codes: z.array(z.string()).describe("UK SIC 2007 five-digit codes that match the segment"),
    osm_tags: z.array(z.object({ key: z.string(), value: z.string() })).describe("OpenStreetMap tags for local businesses, e.g. amenity=restaurant"),
  })),
});
export type IcpOutput = z.infer<typeof IcpSchema>;

export const DiscoveryQuerySchema = z.object({
  intent_summary: z.string(),
  industry: z.string().nullable(),
  keywords: z.array(z.string()),
  location: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable().describe("ISO 3166-1 alpha-2, e.g. GB, US"),
  company_size: z.string().nullable(),
  limit: z.number().describe("Number of companies requested; default 25"),
  uk_sic_codes: z.array(z.string()),
  osm_tags: z.array(z.object({ key: z.string(), value: z.string() })),
  web_search_queries: z.array(z.string()).describe("2-4 search engine queries that would surface company websites"),
});
export type DiscoveryQuery = z.infer<typeof DiscoveryQuerySchema>;

export const PeopleExtractionSchema = z.object({
  people: z.array(z.object({
    full_name: z.string().describe("Exactly as written on the page"),
    title: z.string().nullable(),
    quote: z.string().describe("The exact sentence or line from the page that names this person"),
  })),
});

export const ProspectResearchSchema = z.object({
  summary: z.string(),
  business_model: z.string().nullable(),
  services_observed: z.array(z.string()),
  opportunities: z.array(z.object({ opportunity: z.string(), relevance: z.string(), evidence_url: evidenceUrl })),
  evidence: z.array(z.object({ fact: z.string(), source_url: z.string(), quote: z.string() })),
  sufficient_information: z.boolean().describe("false if the pages gave too little to personalise credibly"),
});
export type ProspectResearchOutput = z.infer<typeof ProspectResearchSchema>;

export const EmailSequenceSchema = z.object({
  emails: z.array(z.object({
    step_number: z.number(),
    subject: z.string(),
    body: z.string().describe("Plain text body without signature or unsubscribe footer"),
    personalization_rationale: z.string(),
    evidence: z.array(z.object({ claim: z.string(), source_url: z.string() })),
    cta: z.string(),
  })),
});
export type EmailSequenceOutput = z.infer<typeof EmailSequenceSchema>;

export const REPLY_CATEGORIES = [
  "interested", "pricing_request", "more_information", "meeting_requested", "not_interested",
  "referral", "wrong_person", "out_of_office", "unsubscribe", "bounce", "automatic_response", "other",
] as const;
export type ReplyCategory = (typeof REPLY_CATEGORIES)[number];

export const ReplyClassificationSchema = z.object({
  category: z.enum(REPLY_CATEGORIES),
  confidence: z.number().describe("0-1"),
  explanation: z.string(),
  recommended_action: z.string(),
  referral_contact: z.string().nullable().describe("Name/email of a person they referred us to, exactly as written; else null"),
  proposed_meeting_times: z.array(z.string()).describe("Times the prospect proposed, quoted exactly; empty if none"),
});

export const ReplyDraftSchema = z.object({
  subject: z.string(),
  body: z.string(),
  rationale: z.string(),
});
