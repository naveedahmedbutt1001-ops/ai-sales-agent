import { httpJson } from "@/lib/providers/http";
import type { CrawledPage, ProviderInfo, SearchResult, WebSearchProvider, WebsiteCrawlingProvider } from "@/lib/providers/types";
import { extractEmails, extractPhones } from "@/lib/normalize";

export const firecrawlInfo: ProviderInfo = {
  id: "firecrawl",
  label: "Firecrawl",
  kinds: ["website_crawling", "web_search"],
  cost: "free_tier",
  envKey: "FIRECRAWL_API_KEY",
  docsUrl: "https://docs.firecrawl.dev/billing",
  notes: "Free plan: 1,000 credits/month, 10 scrapes/min. 1 credit per page; search = 2 credits per 10 results. Renders JavaScript sites. Free plan has no overage (HTTP 402 when exhausted).",
};

type FcScrape = { success: boolean; data?: { markdown?: string; links?: string[]; metadata?: { title?: string | string[]; statusCode?: number; url?: string; sourceURL?: string } }; error?: string };

export class Firecrawl implements WebsiteCrawlingProvider, WebSearchProvider {
  info = firecrawlInfo;
  constructor(private apiKey: string) {}

  async fetchPage(url: string): Promise<CrawledPage> {
    const res = await httpJson<FcScrape>("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ url, formats: ["markdown", "links"], onlyMainContent: false, timeout: 30000 }),
      timeoutMs: 45_000,
    });
    if (!res.success || !res.data) throw new Error(`Firecrawl failed for ${url}: ${res.error ?? "unknown error"}`);
    const md = (res.data.markdown ?? "").slice(0, 40_000);
    const title = Array.isArray(res.data.metadata?.title) ? res.data.metadata?.title[0] : res.data.metadata?.title;
    return {
      url,
      finalUrl: res.data.metadata?.url ?? url,
      status: res.data.metadata?.statusCode ?? 200,
      title: title ?? null,
      text: md,
      links: (res.data.links ?? []).slice(0, 300).map((href) => ({ href, text: "" })),
      emails: extractEmails(md),
      phones: extractPhones(md),
      provider: this.info.id,
    };
  }

  async search(query: string, opts: { maxResults?: number } = {}): Promise<SearchResult[]> {
    const res = await httpJson<{ success: boolean; data?: { web?: { url: string; title?: string; description?: string }[] } }>(
      "https://api.firecrawl.dev/v2/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ query, limit: Math.min(opts.maxResults ?? 10, 20) }),
      },
    );
    return (res.data?.web ?? []).map((r) => ({ title: r.title ?? r.url, url: r.url, snippet: r.description ?? "" }));
  }
}
