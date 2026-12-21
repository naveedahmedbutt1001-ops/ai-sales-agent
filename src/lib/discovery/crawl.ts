import "server-only";
import { db } from "@/lib/supabase/admin";
import { crawlers, recordProviderUsage } from "@/lib/providers/registry";
import { getSettings } from "@/lib/settings";
import { domainFromUrl } from "@/lib/normalize";
import { sha256 } from "@/lib/crypto";
import type { CrawledPage } from "@/lib/providers/types";
import { RetryableError } from "@/lib/errors";

/** Fetch a page through the cache, trying the free built-in reader first. */
export async function crawlPage(url: string, opts: { force?: boolean } = {}): Promise<CrawledPage | null> {
  const settings = await getSettings();
  if (!opts.force) {
    const since = new Date(Date.now() - settings.crawl_cache_days * 86400_000).toISOString();
    const hit = await db().from("crawl_cache").select("*").eq("url", url).gte("fetched_at", since).maybeSingle();
    if (hit.data) {
      return {
        url, finalUrl: url, status: hit.data.http_status ?? 200, title: hit.data.title, text: hit.data.content_text ?? "",
        links: hit.data.links ?? [], emails: hit.data.emails ?? [], phones: hit.data.phones ?? [], provider: `${hit.data.provider} (cached)`,
      };
    }
  }
  const list = await crawlers();
  let lastErr: unknown = null;
  for (const c of list) {
    try {
      const page = await c.fetchPage(url);
      if (c.info.cost !== "free") await recordProviderUsage(c.info.id, 1);
      // Thin pages are usually JavaScript-rendered; try the next provider if there is one.
      if (page.text.length < 250 && c !== list[list.length - 1]) { lastErr = new Error("thin page"); continue; }
      await db().from("crawl_cache").upsert({
        url, domain: domainFromUrl(page.finalUrl) ?? new URL(url).hostname, provider: c.info.id, http_status: page.status,
        title: page.title, content_text: page.text, links: page.links, emails: page.emails, phones: page.phones,
        content_hash: sha256(page.text), fetched_at: new Date().toISOString(),
      });
      return page;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr instanceof RetryableError) throw lastErr;
  return null;
}

const PRIORITY: [RegExp, number][] = [
  [/(services?|solutions?|what-we-do|products?|offer)/i, 10],
  [/(pricing|prices|plans|packages|fees|rates)/i, 9],
  [/(about|who-we-are|our-story|company)/i, 8],
  [/(case-stud|portfolio|our-work|work|clients|testimonials|reviews|success)/i, 7],
  [/(industr|sectors|who-we-help|customers)/i, 6],
  [/(team|people|leadership|staff|meet|management|directors|partners)/i, 5],
  [/(contact|get-in-touch|enquir)/i, 4],
];

/** Same-site links ranked by how useful they are for understanding a business. */
export function rankInternalLinks(page: CrawledPage, max: number, extraPatterns: [RegExp, number][] = []): string[] {
  const host = domainFromUrl(page.finalUrl) ?? domainFromUrl(page.url);
  const scored = new Map<string, number>();
  for (const l of page.links) {
    let u: URL;
    try { u = new URL(l.href); } catch { continue; }
    if (domainFromUrl(u.toString()) !== host) continue;
    if (/\.(pdf|jpe?g|png|gif|zip|docx?|xlsx?)$/i.test(u.pathname)) continue;
    if (/(login|cart|checkout|account|wp-admin|privacy|cookie|terms|feed|tag\/|category\/|\?)/i.test(u.pathname + u.search)) continue;
    const key = `${u.origin}${u.pathname.replace(/\/$/, "")}`;
    if (key === `${new URL(page.finalUrl).origin}`) continue;
    const hay = `${u.pathname} ${l.text}`;
    let score = 0;
    for (const [re, s] of [...extraPatterns, ...PRIORITY]) if (re.test(hay)) score = Math.max(score, s);
    if (score > 0) scored.set(key, Math.max(scored.get(key) ?? 0, score - u.pathname.split("/").length * 0.1));
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => k);
}

export type SourcePage = { url: string; title: string | null; text: string };

export function pagesAsPrompt(pages: SourcePage[], perPage = 6000): string {
  return pages.map((p, i) => `<source index="${i + 1}" url="${p.url}">\n<title>${p.title ?? ""}</title>\n${p.text.slice(0, perPage)}\n</source>`).join("\n\n");
}

/** Replace any URL the model cites that was not actually provided with null. */
export function onlyKnownUrl(url: string | null | undefined, known: Set<string>): string | null {
  if (!url) return null;
  const norm = (u: string) => u.replace(/\/$/, "").replace(/^http:/, "https:").replace("://www.", "://");
  const n = norm(url);
  for (const k of known) if (norm(k) === n) return k;
  return null;
}
