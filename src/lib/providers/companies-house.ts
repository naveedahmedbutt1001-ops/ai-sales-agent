import { httpJson } from "@/lib/providers/http";
import { normalizeCompanyName, splitName } from "@/lib/normalize";
import type {
  CompanyDiscoveryProvider, CompanyRef, DiscoveredCompany, DiscoveredPerson, DiscoveryFilters,
  PersonDiscoveryProvider, ProviderInfo,
} from "@/lib/providers/types";

const BASE = "https://api.company-information.service.gov.uk";

export const companiesHouseInfo: ProviderInfo = {
  id: "companies_house",
  label: "Companies House (UK)",
  kinds: ["company_discovery", "person_discovery"],
  cost: "free",
  envKey: "COMPANIES_HOUSE_API_KEY",
  docsUrl: "https://developer.company-information.service.gov.uk/",
  notes: "Official UK registry. Free API key. 600 requests per 5 minutes. No websites or emails; officers are public record.",
};

type CHAddress = { address_line_1?: string; address_line_2?: string; locality?: string; region?: string; postal_code?: string; country?: string };
type CHCompany = {
  company_name: string; company_number: string; company_status?: string; company_type?: string;
  date_of_creation?: string; registered_office_address?: CHAddress; sic_codes?: string[];
};
type CHOfficer = {
  name: string; officer_role: string; appointed_on?: string; resigned_on?: string; occupation?: string;
  links?: { officer?: { appointments?: string } };
};

export class CompaniesHouse implements CompanyDiscoveryProvider, PersonDiscoveryProvider {
  info = companiesHouseInfo;
  constructor(private apiKey: string) {}

  private headers() {
    return { Authorization: `Basic ${Buffer.from(`${this.apiKey}:`).toString("base64")}` };
  }

  async searchCompanies(f: DiscoveryFilters): Promise<DiscoveredCompany[]> {
    if (f.country && !["GB", "UK"].includes(f.country.toUpperCase())) return [];
    const params = new URLSearchParams();
    params.append("company_status", "active");
    if (f.sicCodes.length) params.append("sic_codes", f.sicCodes.slice(0, 10).join(","));
    const loc = f.city ?? f.location;
    if (loc) params.append("location", loc);
    if (!f.sicCodes.length && f.keywords[0]) params.append("company_name_includes", f.keywords[0]);
    params.append("size", String(Math.min(Math.max(f.limit, 1), 500)));
    const data = await httpJson<{ items?: CHCompany[] }>(`${BASE}/advanced-search/companies?${params}`, { headers: this.headers() });
    return (data.items ?? []).map((c) => this.toCompany(c));
  }

  private toCompany(c: CHCompany): DiscoveredCompany {
    const a = c.registered_office_address ?? {};
    return {
      name: c.company_name,
      address: [a.address_line_1, a.address_line_2].filter(Boolean).join(", ") || null,
      city: a.locality ?? null,
      region: a.region ?? null,
      postcode: a.postal_code ?? null,
      country: "GB",
      industry: c.sic_codes?.length ? `SIC ${c.sic_codes.join(", ")}` : null,
      registrySource: "companies_house",
      registryNumber: c.company_number,
      registryStatus: c.company_status ?? null,
      incorporatedOn: c.date_of_creation ?? null,
      source: "companies_house",
      sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${c.company_number}`,
      raw: { sic_codes: c.sic_codes ?? [], company_type: c.company_type ?? null },
    };
  }

  /** Look up a company by name when it came from another source (e.g. map data). */
  async findByName(name: string): Promise<DiscoveredCompany | null> {
    const data = await httpJson<{ items?: { title: string; company_number: string; company_status?: string; address?: CHAddress; date_of_creation?: string }[] }>(
      `${BASE}/search/companies?q=${encodeURIComponent(name)}&items_per_page=5`, { headers: this.headers() });
    const target = normalizeCompanyName(name);
    const hit = (data.items ?? []).find((i) => normalizeCompanyName(i.title) === target && i.company_status === "active");
    if (!hit) return null;
    return this.toCompany({ company_name: hit.title, company_number: hit.company_number, company_status: hit.company_status, registered_office_address: hit.address, date_of_creation: hit.date_of_creation });
  }

  async findPeople(company: CompanyRef): Promise<DiscoveredPerson[]> {
    if (company.registrySource !== "companies_house" || !company.registryNumber) return [];
    const data = await httpJson<{ items?: CHOfficer[] }>(
      `${BASE}/company/${encodeURIComponent(company.registryNumber)}/officers?items_per_page=35&register_view=false`, { headers: this.headers() });
    return (data.items ?? [])
      .filter((o) => !o.resigned_on && ["director", "llp-designated-member", "llp-member", "managing-officer"].includes(o.officer_role))
      .map((o) => ({
        fullName: splitName(o.name).display,
        title: o.occupation && o.occupation.toLowerCase() !== "director" ? `Director (${o.occupation})` : "Director",
        profileUrl: null,
        source: "companies_house_officers",
        sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${company.registryNumber}/officers`,
        confidence: 0.95,
        appointedOn: o.appointed_on ?? null,
      }));
  }
}
