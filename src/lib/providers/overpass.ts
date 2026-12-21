import { httpJson } from "@/lib/providers/http";
import { normalizeWebsite, domainFromUrl } from "@/lib/normalize";
import type { CompanyDiscoveryProvider, DiscoveredCompany, DiscoveryFilters, ProviderInfo } from "@/lib/providers/types";
import { RetryableError } from "@/lib/errors";

export const overpassInfo: ProviderInfo = {
  id: "overpass",
  label: "OpenStreetMap (Overpass + Nominatim)",
  kinds: ["company_discovery"],
  cost: "free",
  docsUrl: "https://wiki.openstreetmap.org/wiki/Overpass_API",
  notes: "Free, worldwide local business data (restaurants, shops, offices) with websites and phones where mappers added them. ODbL licence; fair-use rate limits (1 geocode/sec).",
};

type NominatimHit = { osm_type: string; osm_id: number; display_name: string; boundingbox: [string, string, string, string]; class: string; type: string };
type OverpassEl = { type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> };

let lastGeocode = 0;

export class Overpass implements CompanyDiscoveryProvider {
  info = overpassInfo;
  constructor(
    private overpassUrl = process.env.OVERPASS_API_URL ?? "https://overpass-api.de/api/interpreter",
    private nominatimUrl = process.env.NOMINATIM_API_URL ?? "https://nominatim.openstreetmap.org",
  ) {}

  private async geocode(place: string): Promise<NominatimHit | null> {
    const wait = 1100 - (Date.now() - lastGeocode);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastGeocode = Date.now();
    const email = process.env.CONTACT_EMAIL_FOR_APIS ? `&email=${encodeURIComponent(process.env.CONTACT_EMAIL_FOR_APIS)}` : "";
    const hits = await httpJson<NominatimHit[]>(`${this.nominatimUrl}/search?format=json&limit=1&q=${encodeURIComponent(place)}${email}`);
    return hits[0] ?? null;
  }

  async searchCompanies(f: DiscoveryFilters): Promise<DiscoveredCompany[]> {
    const place = [f.city ?? f.location, f.country].filter(Boolean).join(", ");
    if (!place || !f.osmTags.length) return [];
    const geo = await this.geocode(place);
    if (!geo) return [];

    // Use the admin area when Nominatim returns a relation; otherwise the bounding box.
    let areaClause: string;
    let scope: string;
    if (geo.osm_type === "relation") {
      areaClause = `area(id:${3600000000 + geo.osm_id})->.a;`;
      scope = "(area.a)";
    } else {
      const [s, n, w, e] = geo.boundingbox;
      areaClause = "";
      scope = `(${s},${w},${n},${e})`;
    }
    const selectors = f.osmTags
      .slice(0, 6)
      .map((t) => `nwr["${t.key.replace(/"/g, "")}"="${t.value.replace(/"/g, "")}"]["name"]${scope};`)
      .join("");
    const query = `[out:json][timeout:60];${areaClause}(${selectors});out center tags ${Math.min(f.limit * 3, 1500)};`;

    let data: { elements?: OverpassEl[]; remark?: string };
    try {
      data = await httpJson(this.overpassUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `data=${encodeURIComponent(query)}`,
        timeoutMs: 70_000,
      });
    } catch (e) {
      if (e instanceof RetryableError) throw e;
      throw new Error(`Overpass query failed: ${e instanceof Error ? e.message : e}`);
    }

    const out: DiscoveredCompany[] = [];
    for (const el of data.elements ?? []) {
      const t = el.tags ?? {};
      if (!t.name) continue;
      const websiteRaw = t.website ?? t["contact:website"] ?? t.url ?? null;
      const website = normalizeWebsite(websiteRaw);
      const lat = el.lat ?? el.center?.lat ?? null;
      const lon = el.lon ?? el.center?.lon ?? null;
      const category = t.amenity ?? t.shop ?? t.office ?? t.craft ?? t.healthcare ?? t.leisure ?? t.tourism ?? null;
      out.push({
        name: t.name,
        website,
        domain: domainFromUrl(website),
        address: [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" ") || null,
        city: t["addr:city"] ?? f.city ?? null,
        postcode: t["addr:postcode"] ?? null,
        country: t["addr:country"] ?? f.country ?? null,
        latitude: lat,
        longitude: lon,
        industry: category ? category.replace(/_/g, " ") : f.industry ?? null,
        phone: t.phone ?? t["contact:phone"] ?? null,
        email: t.email ?? t["contact:email"] ?? null,
        description: t.description ?? (t.cuisine ? `Cuisine: ${t.cuisine.replace(/;/g, ", ")}` : null),
        source: "overpass",
        sourceUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
        raw: { osm: `${el.type}/${el.id}`, brand: t.brand ?? null, operator: t.operator ?? null },
      });
    }
    // Prefer independents with websites: chains carry a brand tag.
    out.sort((a, b) => Number(Boolean(b.website)) - Number(Boolean(a.website)));
    return out;
  }
}
