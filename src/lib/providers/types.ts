/**
 * Provider abstraction. Core features depend only on these interfaces, so
 * providers can be swapped or added without touching business logic.
 * Every adapter returns only data it actually received; nothing is invented.
 */

export type ProviderKind =
  | "company_discovery" | "person_discovery" | "contact_enrichment"
  | "email_verification" | "web_search" | "website_crawling";

export type ProviderInfo = {
  id: string;
  label: string;
  kinds: ProviderKind[];
  /** "free" = no key or free public API; "free_tier" = keyed free tier; "paid" = can incur charges */
  cost: "free" | "free_tier" | "paid";
  envKey?: string;
  docsUrl: string;
  notes: string;
};

export type DiscoveryFilters = {
  /** Original natural-language request, kept for audit. */
  query: string;
  industry?: string | null;
  keywords: string[];
  location?: string | null;
  city?: string | null;
  country?: string | null;            // ISO-3166 alpha-2 when known
  companySize?: string | null;
  sicCodes: string[];                 // UK SIC 2007 codes (Companies House)
  osmTags: { key: string; value: string }[]; // OpenStreetMap tags (local businesses)
  limit: number;
};

export type DiscoveredCompany = {
  name: string;
  website?: string | null;
  domain?: string | null;
  address?: string | null;
  city?: string | null;
  region?: string | null;
  postcode?: string | null;
  country?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  industry?: string | null;
  description?: string | null;
  phone?: string | null;
  email?: string | null;
  companySize?: string | null;
  registrySource?: string | null;
  registryNumber?: string | null;
  registryStatus?: string | null;
  incorporatedOn?: string | null;
  source: string;
  sourceUrl?: string | null;
  raw?: unknown;
};

export interface CompanyDiscoveryProvider {
  info: ProviderInfo;
  searchCompanies(filters: DiscoveryFilters): Promise<DiscoveredCompany[]>;
}

export type CompanyRef = {
  name: string;
  domain?: string | null;
  website?: string | null;
  registrySource?: string | null;
  registryNumber?: string | null;
};

export type DiscoveredPerson = {
  fullName: string;
  title?: string | null;
  profileUrl?: string | null;
  source: string;
  sourceUrl?: string | null;
  confidence: number; // 0..1
  appointedOn?: string | null;
};

export interface PersonDiscoveryProvider {
  info: ProviderInfo;
  findPeople(company: CompanyRef): Promise<DiscoveredPerson[]>;
}

export type FoundEmail = {
  email: string;
  confidence: number; // provider-reported, 0..1
  source: string;
  sourceUrl?: string | null;
  providerVerification?: VerificationStatus | null;
};

export interface ContactEnrichmentProvider {
  info: ProviderInfo;
  findEmail(input: { firstName: string; lastName: string; domain: string; fullName?: string }): Promise<FoundEmail | null>;
}

export type VerificationStatus =
  | "syntax_invalid" | "no_mx" | "mx_found" | "valid" | "invalid" | "risky" | "catch_all" | "unknown";

export type VerificationResult = {
  email: string;
  status: VerificationStatus;
  subStatus?: string | null;
  provider: string;
  raw?: unknown;
};

export interface EmailVerificationProvider {
  info: ProviderInfo;
  verify(email: string): Promise<VerificationResult>;
}

export type SearchResult = { title: string; url: string; snippet: string; score?: number | null };

export interface WebSearchProvider {
  info: ProviderInfo;
  search(query: string, opts?: { maxResults?: number; country?: string | null }): Promise<SearchResult[]>;
}

export type CrawledPage = {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  text: string;          // readable text / markdown, truncated
  links: { href: string; text: string }[];
  emails: string[];
  phones: string[];
  provider: string;
};

export interface WebsiteCrawlingProvider {
  info: ProviderInfo;
  fetchPage(url: string): Promise<CrawledPage>;
}
