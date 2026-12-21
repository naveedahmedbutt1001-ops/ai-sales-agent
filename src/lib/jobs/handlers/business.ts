import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { runStructured } from "@/lib/ai/claude";
import { BUSINESS_INTEL_SYSTEM, COMPETITOR_SYSTEM, ICP_SYSTEM } from "@/lib/ai/prompts";
import { BusinessIntelSchema, CompetitorResearchSchema, IcpSchema, type BusinessIntel } from "@/lib/ai/schemas";
import { crawlPage, onlyKnownUrl, pagesAsPrompt, rankInternalLinks, type SourcePage } from "@/lib/discovery/crawl";
import { webSearchProvider, recordProviderUsage } from "@/lib/providers/registry";
import { setProgress, type Job } from "@/lib/jobs/queue";
import { getSettings } from "@/lib/settings";
import { logActivity } from "@/lib/activity";
import { ConfigurationRequiredError } from "@/lib/errors";
import { domainFromUrl, normalizeWebsite } from "@/lib/normalize";
import type { JobOutcome } from "@/lib/jobs/runner";

export function businessProfileText(b: Record<string, unknown>): string {
  const services = ((b.services as { name: string; description: string | null }[]) ?? []).map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n");
  return [
    `<owner_profile>`,
    `Name: ${b.name}`,
    `Website: ${b.website ?? "n/a"}`,
    `Description: ${b.description ?? "n/a"}`,
    `Services:\n${services || "n/a"}`,
    `Pricing: ${b.pricing ?? "n/a"}`,
    `Target market: ${b.target_market ?? "n/a"}`,
    `Target countries: ${((b.target_countries as string[]) ?? []).join(", ") || "n/a"}`,
    `Brand voice: ${b.brand_voice ?? "n/a"}`,
    `USPs: ${((b.unique_selling_points as string[]) ?? []).join("; ") || "n/a"}`,
    `Competitive advantages: ${((b.competitive_advantages as string[]) ?? []).join("; ") || "n/a"}`,
    `</owner_profile>`,
  ].join("\n");
}

export async function latestIntel(businessId: string): Promise<{ summary: string | null; content: BusinessIntel } | null> {
  const r = await db().from("research_reports").select("summary, content").eq("business_id", businessId).eq("report_type", "business_intelligence").eq("status", "completed").order("updated_at", { ascending: false }).limit(1).maybeSingle();
  return r.data ? { summary: r.data.summary, content: r.data.content as BusinessIntel } : null;
}

export async function analyzeBusiness(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const force = Boolean(job.payload.force);
  const b = must(await db().from("businesses").select("*").eq("id", businessId).single(), "business");
  if (!b.website) throw new ConfigurationRequiredError("business_website", "Business has no website");
  const settings = await getSettings();

  if (!force) {
    const since = new Date(Date.now() - settings.research_cache_days * 86400_000).toISOString();
    const recent = await db().from("research_reports").select("id").eq("business_id", businessId).eq("report_type", "business_intelligence").eq("status", "completed").gte("updated_at", since).limit(1).maybeSingle();
    if (recent.data) return { kind: "done", result: { skipped: "recent report exists", report_id: recent.data.id } };
  }

  const report = must(await db().from("research_reports").insert({ business_id: businessId, report_type: "business_intelligence", status: "running", title: `${b.name} website analysis`, job_id: job.id }).select("id").single(), "create report");
  try {
    await setProgress(job.id, { message: "Reading homepage", done: 0, total: 9 });
    const home = await crawlPage(normalizeWebsite(b.website) ?? b.website, { force });
    if (!home || !home.text) throw new Error(`Could not read ${b.website}. Check the URL or connect Firecrawl for JavaScript-heavy sites.`);
    const pages: SourcePage[] = [{ url: home.finalUrl, title: home.title, text: home.text }];
    const links = rankInternalLinks(home, 8);
    for (const [i, url] of links.entries()) {
      await setProgress(job.id, { message: `Reading ${new URL(url).pathname}`, done: i + 1, total: links.length + 1 });
      try {
        const p = await crawlPage(url, { force });
        if (p?.text && p.text.length > 150) pages.push({ url: p.finalUrl, title: p.title, text: p.text });
      } catch { /* skip unreadable page */ }
    }
    await setProgress(job.id, { message: `Analysing ${pages.length} pages with Claude`, done: links.length + 1, total: links.length + 2 });
    const { output, runId } = await runStructured({
      agent: "business_intel",
      businessId,
      jobId: job.id,
      system: BUSINESS_INTEL_SYSTEM,
      user: `${businessProfileText(b)}\n\nWebsite pages:\n${pagesAsPrompt(pages)}\n\nProduce the business intelligence report.`,
      schema: BusinessIntelSchema,
      reuseCached: !force,
      summary: `Analyse ${b.website} (${pages.length} pages)`,
    });
    const known = new Set(pages.map((p) => p.url));
    const clean: BusinessIntel = {
      ...output,
      offerings: output.offerings.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
      target_customers: output.target_customers.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
      customer_problems: output.customer_problems.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
      unique_selling_points: output.unique_selling_points.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
      pricing_observations: output.pricing_observations.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
      case_studies: output.case_studies.map((o) => ({ ...o, evidence_url: onlyKnownUrl(o.evidence_url, known) })),
    };
    await db().from("research_reports").update({
      status: "completed", content: clean, summary: clean.summary,
      sources: pages.map((p) => ({ url: p.url, title: p.title })), error: null,
    }).eq("id", report.id);
    await logActivity({ businessId, actor: "ai", action: "business.analyzed", entityType: "research_report", entityId: report.id, details: { pages: pages.length, agent_run_id: runId } });
    return { kind: "done", result: { report_id: report.id, pages: pages.length } };
  } catch (e) {
    await db().from("research_reports").update({ status: "failed", error: e instanceof Error ? e.message : String(e) }).eq("id", report.id);
    throw e;
  }
}

export async function researchCompetitors(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const b = must(await db().from("businesses").select("*").eq("id", businessId).single(), "business");
  const search = await webSearchProvider();
  if (!search) throw new ConfigurationRequiredError("web_search", "Competitor research needs a web search provider (Tavily or Firecrawl). Add a key in Integrations.");
  const intel = await latestIntel(businessId);
  const services = ((b.services as { name: string }[]) ?? []).map((s) => s.name).slice(0, 3);
  const geo = (b.target_countries as string[])?.[0] ?? "";
  const queries = (services.length ? services : [b.description ?? b.name]).slice(0, 3).map((s) => `${s} company ${geo}`.trim());
  const ownDomain = domainFromUrl(b.website);

  const results = new Map<string, { title: string; url: string; snippet: string }>();
  for (const q of queries) {
    const r = await search.search(q, { maxResults: 8 });
    await recordProviderUsage(search.info.id, 1);
    for (const x of r) {
      const d = domainFromUrl(x.url);
      if (!d || d === ownDomain) continue;
      if (!results.has(d)) results.set(d, x);
    }
  }
  await setProgress(job.id, { message: `Reading ${Math.min(results.size, 8)} candidate competitor sites` });
  const pages: SourcePage[] = [];
  for (const [, r] of [...results].slice(0, 8)) {
    try {
      const p = await crawlPage(normalizeWebsite(r.url) ?? r.url);
      if (p?.text) pages.push({ url: p.finalUrl, title: p.title, text: p.text });
    } catch {
      pages.push({ url: r.url, title: r.title, text: r.snippet });
    }
  }
  const snippets = [...results.values()].map((r) => `- ${r.title} (${r.url}): ${r.snippet.slice(0, 300)}`).join("\n");
  const { output, runId } = await runStructured({
    agent: "competitor_research",
    businessId,
    jobId: job.id,
    system: COMPETITOR_SYSTEM,
    user: `${businessProfileText(b)}\n\n${intel ? `<owner_intel_summary>${intel.summary}</owner_intel_summary>\n\n` : ""}Search results:\n${snippets}\n\nCompetitor pages:\n${pagesAsPrompt(pages, 3500)}`,
    schema: CompetitorResearchSchema,
    summary: `Competitors for ${b.name}`,
  });
  const known = new Set([...pages.map((p) => p.url), ...[...results.values()].map((r) => r.url)]);
  const report = must(await db().from("research_reports").insert({
    business_id: businessId, report_type: "competitor", status: "completed", title: `${b.name} competitors`,
    summary: output.market_notes, content: output, sources: [...known].map((url) => ({ url })), job_id: job.id,
  }).select("id").single(), "save competitor report");
  let saved = 0;
  for (const c of output.competitors) {
    const website = normalizeWebsite(c.website);
    const domain = domainFromUrl(website);
    if (!domain || domain === ownDomain) continue;
    // Only keep competitors whose domain actually appeared in the search results.
    if (![...known].some((u) => domainFromUrl(u) === domain)) continue;
    const r = await db().from("competitors").upsert({
      business_id: businessId, name: c.name, website, domain, positioning: c.positioning, strengths: c.strengths, weaknesses: c.weaknesses,
      source_url: onlyKnownUrl(c.evidence_url, known), report_id: report.id,
    }, { onConflict: "business_id,domain" });
    if (!r.error) saved++;
  }
  await logActivity({ businessId, actor: "ai", action: "competitors.researched", entityType: "research_report", entityId: report.id, details: { saved, agent_run_id: runId } });
  return { kind: "done", result: { saved } };
}

export async function generateIcp(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const request = String(job.payload.request ?? "Identify the best customer segments for this business.");
  const b = must(await db().from("businesses").select("*").eq("id", businessId).single(), "business");
  const intel = await latestIntel(businessId);
  const competitors = must(await db().from("competitors").select("name, positioning").eq("business_id", businessId).limit(10), "competitors");
  const knowledge = must(await db().from("business_knowledge").select("kind, title, content, source_url").eq("business_id", businessId).limit(30), "knowledge");
  const sources = new Set<string>();
  if (b.website) sources.add(b.website);
  const intelBlock = intel ? `<website_intelligence>\n${JSON.stringify(intel.content)}\n</website_intelligence>` : "<website_intelligence>Not yet analysed.</website_intelligence>";
  for (const k of knowledge) if (k.source_url) sources.add(k.source_url);
  const { output, runId } = await runStructured({
    agent: "icp",
    businessId,
    jobId: job.id,
    system: ICP_SYSTEM,
    user: `${businessProfileText(b)}\n\n${intelBlock}\n\n<knowledge_base>\n${knowledge.map((k) => `- [${k.kind}] ${k.title}: ${k.content}`).join("\n")}\n</knowledge_base>\n\n<competitors>\n${competitors.map((c) => `- ${c.name}: ${c.positioning}`).join("\n")}\n</competitors>\n\nOwner request: ${request}\n\nPropose 3-6 segments.`,
    schema: IcpSchema,
    summary: request.slice(0, 200),
  });
  const intelUrls = new Set<string>([...sources]);
  if (intel) {
    const c = intel.content;
    for (const arr of [c.offerings, c.target_customers, c.customer_problems, c.unique_selling_points, c.case_studies]) {
      for (const x of arr as { evidence_url: string | null }[]) if (x.evidence_url) intelUrls.add(x.evidence_url);
    }
  }
  const rows = output.segments.map((s) => ({
    business_id: businessId,
    name: s.name, industry: s.industry, company_type: s.company_type, geography: s.geography, company_size: s.company_size,
    decision_maker_titles: s.decision_maker_titles, business_needs: s.business_needs,
    suitability_score: Math.max(0, Math.min(100, Math.round(s.suitability_score))),
    rationale: s.rationale,
    evidence: s.evidence.map((e) => ({ claim: e.claim, source_url: onlyKnownUrl(e.source_url, intelUrls) })),
    sources: [...intelUrls].slice(0, 20),
    search_keywords: s.search_keywords,
    sic_codes: s.uk_sic_codes.filter((c) => /^\d{5}$/.test(c)),
    osm_tags: s.osm_tags.filter((t) => /^[a-z:_]+$/.test(t.key) && /^[a-z0-9_;:-]+$/i.test(t.value)),
    status: "suggested", request_text: request, job_id: job.id,
  }));
  const ins = await db().from("icp_segments").insert(rows).select("id");
  if (ins.error) throw new Error(ins.error.message);
  await logActivity({ businessId, actor: "ai", action: "icp.generated", details: { count: rows.length, request, agent_run_id: runId } });
  return { kind: "done", result: { segments: rows.length } };
}
