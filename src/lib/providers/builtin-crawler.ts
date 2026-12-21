import * as cheerio from "cheerio";
import { USER_AGENT } from "@/lib/providers/http";
import { extractEmails, extractPhones } from "@/lib/normalize";
import type { CrawledPage, ProviderInfo, WebsiteCrawlingProvider } from "@/lib/providers/types";
import { RetryableError } from "@/lib/errors";

export const builtinCrawlerInfo: ProviderInfo = {
  id: "builtin_crawler",
  label: "Built-in website reader",
  kinds: ["website_crawling"],
  cost: "free",
  docsUrl: "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API",
  notes: "Fetches public pages directly from the server, respects robots.txt, no JavaScript rendering.",
};

const MAX_BYTES = 1_500_000;
const robotsCache = new Map<string, { at: number; disallow: string[] }>();

async function robotsDisallows(url: URL): Promise<string[]> {
  const key = url.origin;
  const hit = robotsCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.disallow;
  const disallow: string[] = [];
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(`${url.origin}/robots.txt`, { headers: { "User-Agent": USER_AGENT }, signal: ctrl.signal });
    clearTimeout(t);
    if (res.ok) {
      const lines = (await res.text()).split(/\r?\n/);
      let applies = false;
      for (const raw of lines) {
        const line = raw.split("#")[0].trim();
        const [k, ...rest] = line.split(":");
        const v = rest.join(":").trim();
        if (/^user-agent$/i.test(k)) applies = v === "*" || /personalsalesagent/i.test(v);
        else if (applies && /^disallow$/i.test(k) && v) disallow.push(v);
      }
    }
  } catch {
    // No robots.txt reachable: treat as allowed.
  }
  robotsCache.set(key, { at: Date.now(), disallow });
  return disallow;
}

function decodeCfEmail(hex: string): string {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

export function parseHtml(html: string, finalUrl: string, provider: string, status: number): CrawledPage {
  const $ = cheerio.load(html);
  const cfEmails: string[] = [];
  $("[data-cfemail]").each((_, el) => {
    const hex = $(el).attr("data-cfemail");
    if (hex) cfEmails.push(decodeCfEmail(hex));
  });
  const mailtos: string[] = [];
  $("a[href^='mailto:']").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    mailtos.push(decodeURIComponent(href.replace(/^mailto:/i, "").split("?")[0]));
  });
  const tels: string[] = [];
  $("a[href^='tel:']").each((_, el) => { tels.push(($(el).attr("href") ?? "").replace(/^tel:/i, "")); });

  const links: { href: string; text: string }[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    if (/^(mailto|tel|javascript):/i.test(href) || href.startsWith("#")) return;
    try {
      const abs = new URL(href, finalUrl).toString().split("#")[0];
      links.push({ href: abs, text: $(el).text().replace(/\s+/g, " ").trim().slice(0, 120) });
    } catch {
      /* ignore malformed */
    }
  });

  $("script, style, noscript, svg, iframe, template").remove();
  const title = $("title").first().text().trim() || $("h1").first().text().trim() || null;
  const metaDesc = $("meta[name='description']").attr("content")?.trim();
  const blocks: string[] = [];
  $("h1, h2, h3, h4, p, li, td, address, blockquote, dt, dd").each((_, el) => {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (t.length > 1) blocks.push(t);
  });
  let text = (metaDesc ? `${metaDesc}\n` : "") + [...new Set(blocks)].join("\n");
  if (text.length < 200) text = $("body").text().replace(/\s+/g, " ").trim();
  text = text.slice(0, 40_000);

  const emails = [...new Set([...mailtos, ...cfEmails, ...extractEmails(text)].map((e) => e.toLowerCase().trim()))]
    .filter((e) => /@/.test(e));
  const phones = [...new Set([...tels, ...extractPhones(text)])].slice(0, 10);
  const seen = new Set<string>();
  const uniqLinks = links.filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true))).slice(0, 300);
  return { url: finalUrl, finalUrl, status, title, text, links: uniqLinks, emails, phones, provider };
}

export class BuiltinCrawler implements WebsiteCrawlingProvider {
  info = builtinCrawlerInfo;

  async fetchPage(url: string): Promise<CrawledPage> {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only http(s) URLs can be crawled");
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(u.hostname) || u.hostname.endsWith(".internal")) {
      throw new Error("Refusing to crawl a private network address");
    }
    const disallow = await robotsDisallows(u);
    if (disallow.some((p) => u.pathname.startsWith(p))) {
      throw new Error(`robots.txt disallows ${u.pathname} on ${u.hostname}`);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(u, {
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
        redirect: "follow",
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new RetryableError(`Could not reach ${u.hostname}: ${e instanceof Error ? e.message : e}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`${u.hostname} returned ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("html")) {
      return { url, finalUrl: res.url, status: res.status, title: null, text: "", links: [], emails: [], phones: [], provider: this.info.id };
    }
    const reader = res.body?.getReader();
    let received = 0;
    const chunks: Uint8Array[] = [];
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        received += value.length;
        chunks.push(value);
        if (received > MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
    }
    const html = Buffer.concat(chunks).toString("utf8");
    const page = parseHtml(html, res.url || url, this.info.id, res.status);
    return { ...page, url };
  }
}
