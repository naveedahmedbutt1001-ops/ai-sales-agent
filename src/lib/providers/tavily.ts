import { httpJson } from "@/lib/providers/http";
import type { CrawledPage, ProviderInfo, SearchResult, WebSearchProvider, WebsiteCrawlingProvider } from "@/lib/providers/types";
import { extractEmails, extractPhones } from "@/lib/normalize";

export const tavilyInfo: ProviderInfo = {
  id: "tavily",
  label: "Tavily search",
  kinds: ["web_search", "website_crawling"],
  cost: "free_tier",
  envKey: "TAVILY_API_KEY",
  docsUrl: "https://docs.tavily.com/documentation/api-credits",
  notes: "1,000 free credits/month (no card). Basic search = 1 credit; extract = 1 credit per 5 URLs. Pay-as-you-go ($0.008/credit) only if you enable it in Tavily.",
};

export class Tavily implements WebSearchProvider, WebsiteCrawlingProvider {
  info = tavilyInfo;
  constructor(private apiKey: string) {}

  async search(query: string, opts: { maxResults?: number; country?: string | null } = {}): Promise<SearchResult[]> {
    const data = await httpJson<{ results?: { title: string; url: string; content: string; score?: number }[] }>(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ query, search_depth: "basic", max_results: Math.min(opts.maxResults ?? 10, 20), include_answer: false }),
      },
    );
    return (data.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content, score: r.score ?? null }));
  }

  async fetchPage(url: string): Promise<CrawledPage> {
    const data = await httpJson<{ results?: { url: string; raw_content?: string }[]; failed_results?: { url: string; error: string }[] }>(
      "https://api.tavily.com/extract",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ urls: [url], extract_depth: "basic", format: "markdown" }),
        timeoutMs: 40_000,
      },
    );
    const r = data.results?.[0];
    if (!r) throw new Error(`Tavily could not extract ${url}: ${data.failed_results?.[0]?.error ?? "no content"}`);
    const text = (r.raw_content ?? "").slice(0, 40_000);
    const links = [...text.matchAll(/\[([^\]]{0,120})\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => ({ text: m[1], href: m[2] }));
    return { url, finalUrl: r.url, status: 200, title: null, text, links, emails: extractEmails(text), phones: extractPhones(text), provider: this.info.id };
  }
}
