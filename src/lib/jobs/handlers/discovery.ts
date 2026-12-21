import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { runStructured } from "@/lib/ai/claude";
import { DISCOVERY_PARSER_SYSTEM, PEOPLE_EXTRACTOR_SYSTEM } from "@/lib/ai/prompts";
import { DiscoveryQuerySchema, PeopleExtractionSchema, type DiscoveryQuery } from "@/lib/ai/schemas";
import {
  companiesHouse, companyDiscoveryProviders, enrichmentProvider, personDiscoveryProviders, recordProviderUsage,
  verificationProvider, webSearchProvider,
} from "@/lib/providers/registry";
import type { DiscoveredCompany, DiscoveryFilters } from "@/lib/providers/types";
import { crawlPage, rankInternalLinks } from "@/lib/discovery/crawl";
import { enqueue, setProgress, type Job } from "@/lib/jobs/queue";
import type { JobOutcome } from "@/lib/jobs/runner";
import { logActivity } from "@/lib/activity";
import {
  domainFromUrl, emailDomain, isGenericEmail, isValidEmailSyntax, normalizeCompanyName, normalizeWebsite, splitName,
} from "@/lib/normalize";
import { scoreLead, SCORING_VERSION } from "@/lib/scoring";
import { RetryableError } from "@/lib/errors";

// ---------------------------------------------------------------------------
// discovery.run — natural-language request -> real companies from sources
// ---------------------------------------------------------------------------

export async function runDiscovery(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const request = String(job.payload.request ?? "");
  const segmentId = (job.payload.icp_segment_id as string | undefined) ?? null;
  const b = must(await db().from("businesses").select("id, name, target_countries, description").eq("id", businessId).single(), "business");
  const segment = segmentId
    ? must(await db().from("icp_segments").select("*").eq("id", segmentId).eq("business_id", businessId).single(), "segment")
    : null;

  await setProgress(job.id, { message: "Interpreting request" });
  let parsed: DiscoveryQuery;
  if (job.payload.filters) {
    parsed = job.payload.filters as DiscoveryQuery;
  } else {
    const { output } = await runStructured({
      agent: "discovery_parser",
      businessId,
      jobId: job.id,
      system: DISCOVERY_PARSER_SYSTEM,
      user: `Business: ${b.name} — ${b.description ?? ""}\nTarget countries: ${(b.target_countries ?? []).join(", ") || "not set"}\n${segment ? `Segment: ${segment.name}; industry ${segment.industry}; geography ${segment.geography}; SIC ${segment.sic_codes.join(",")}; OSM ${JSON.stringify(segment.osm_tags)}\n` : ""}Request: ${request}`,
      schema: DiscoveryQuerySchema,
      summary: request.slice(0, 200),
    });
    parsed = output;
  }
  const limit = Math.max(1, Math.min(Number(job.payload.limit ?? parsed.limit ?? 25), 500));
  const filters: DiscoveryFilters = {
    query: request,
    industry: parsed.industry,
    keywords: parsed.keywords,
    location: parsed.location,
    city: parsed.city,
    country: parsed.country?.toUpperCase() === "UK" ? "GB" : parsed.country?.toUpperCase() ?? null,
    companySize: parsed.company_size,
    sicCodes: [...new Set([...(parsed.uk_sic_codes ?? []), ...(segment?.sic_codes ?? [])])].filter((c) => /^\d{5}$/.test(c)),
    osmTags: [...(parsed.osm_tags ?? []), ...((segment?.osm_tags as { key: string; value: string }[]) ?? [])],
    limit,
  };
  await db().from("background_jobs").update({ payload: { ...job.payload, parsed_filters: filters } }).eq("id", job.id);

  const found: DiscoveredCompany[] = [];
  const sourceErrors: string[] = [];
  const providers = await companyDiscoveryProviders();
  // Local-business categories: map data first (it has websites). Otherwise the registry first.
  const first = filters.osmTags.length ? "overpass" : "companies_house";
  providers.sort((a, z) => Number(z.info.id === first) - Number(a.info.id === first));
  for (const p of providers) {
    if (found.length >= limit * 2) break;
    await setProgress(job.id, { message: `Searching ${p.info.label}` });
    try {
      const r = await p.searchCompanies({ ...filters, limit: limit * 2 });
      await recordProviderUsage(p.info.id, 1);
      found.push(...r);
    } catch (e) {
      if (e instanceof RetryableError && !found.length) throw e;
      sourceErrors.push(`${p.info.label}: ${e instanceof Error ? e.message : e}`);
    }
  }

  const search = await webSearchProvider();
  if (search && found.length < limit && parsed.web_search_queries?.length) {
    await setProgress(job.id, { message: `Searching the web (${search.info.label})` });
    for (const q of parsed.web_search_queries.slice(0, 3)) {
      try {
        const results = await search.search(q, { maxResults: 10, country: filters.country });
        await recordProviderUsage(search.info.id, 1);
        for (const r of results) {
          const domain = domainFromUrl(r.url);
          if (!domain) continue;
          // Use the site's own name from its title; skip listicles and directories.
          if (/\b(top|best|\d+\s+(best|top)|list of|directory|near me|reviews?)\b/i.test(r.title)) continue;
          const name = r.title.split(/\s[|\-–—:]\s/)[0].trim();
          if (!name || name.length > 80) continue;
          found.push({ name, website: normalizeWebsite(r.url), domain, country: filters.country, city: filters.city, description: r.snippet.slice(0, 400), source: search.info.id, sourceUrl: r.url });
        }
      } catch (e) {
        sourceErrors.push(`${search.info.label}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  if (!providers.length && !search) {
    throw new Error("No discovery sources are available. Enable OpenStreetMap or add a Companies House / Tavily key in Integrations.");
  }

  // Deduplicate within the batch deterministically.
  const seen = new Set<string>();
  const unique: DiscoveredCompany[] = [];
  for (const c of found) {
    const keys = [
      c.domain ? `d:${c.domain}` : null,
      c.registryNumber ? `r:${c.registrySource}:${c.registryNumber}` : null,
      `n:${normalizeCompanyName(c.name)}:${(c.postcode ?? c.city ?? "").toLowerCase()}`,
    ].filter(Boolean) as string[];
    if (keys.some((k) => seen.has(k))) continue;
    keys.forEach((k) => seen.add(k));
    unique.push(c);
  }

  let inserted = 0;
  let duplicates = 0;
  for (const c of unique) {
    if (inserted >= limit) break;
    const row = {
      business_id: businessId,
      name: c.name,
      normalized_name: normalizeCompanyName(c.name),
      website: c.website ?? null,
      domain: c.domain ?? domainFromUrl(c.website),
      address: c.address ?? null, city: c.city ?? null, region: c.region ?? null, postcode: c.postcode ?? null, country: c.country ?? null,
      latitude: c.latitude ?? null, longitude: c.longitude ?? null,
      industry: c.industry ?? null, description: c.description ?? null, company_size: c.companySize ?? null, phone: c.phone ?? null,
      registry_source: c.registrySource ?? null, registry_number: c.registryNumber ?? null, registry_status: c.registryStatus ?? null,
      incorporated_on: c.incorporatedOn ?? null,
      discovery_source: c.source, discovery_query: request || segment?.name || null, icp_segment_id: segmentId,
      sources: c.sourceUrl ? [{ url: c.sourceUrl, source: c.source, at: new Date().toISOString() }] : [],
      raw: { ...(c.raw as object ?? {}), email: c.email ?? null },
      discovery_job_id: job.id,
    };
    const r = await db().from("companies").insert(row).select("id").single();
    if (r.error) {
      if (r.error.code === "23505") { duplicates++; continue; }
      throw new Error(r.error.message);
    }
    inserted++;
    await enqueue({ type: "company.enrich", businessId, payload: { company_id: r.data.id }, parentJobId: job.id, idempotencyKey: `enrich:${r.data.id}`, priority: 1 });
    if (inserted % 5 === 0) await setProgress(job.id, { message: `Saved ${inserted} companies`, done: inserted, total: limit });
  }
  await logActivity({ businessId, actor: "ai", action: "discovery.completed", details: { request, inserted, duplicates, candidates: found.length, sourceErrors } });
  return { kind: "done", result: { inserted, duplicates, candidates: found.length, source_errors: sourceErrors, filters } };
}

// ---------------------------------------------------------------------------
// company.enrich — website, registry, people, contacts, leads
// ---------------------------------------------------------------------------

const TEAM_PATTERNS: [RegExp, number][] = [
  [/(team|our-people|people|leadership|management|staff|meet|directors|partners|who-we-are)/i, 12],
  [/(contact|get-in-touch|enquir)/i, 11],
  [/(about)/i, 10],
];

function nameTokens(name: string) {
  return normalizeCompanyName(name).split(" ").filter((t) => t.length > 2);
}

export async function enrichCompany(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const companyId = String(job.payload.company_id);
  const c = must(await db().from("companies").select("*").eq("id", companyId).eq("business_id", businessId).single(), "company");
  const sources = [...((c.sources as { url: string; source: string }[]) ?? [])];
  const patch: Record<string, unknown> = {};

  // 1. Find the website when missing (search result must plausibly be this company).
  let website: string | null = c.website;
  if (!website) {
    const search = await webSearchProvider();
    if (search) {
      const q = `${c.name} ${c.city ?? ""} ${c.country === "GB" ? "UK" : c.country ?? ""}`.trim();
      const results = await search.search(q, { maxResults: 5 });
      await recordProviderUsage(search.info.id, 1);
      const tokens = nameTokens(c.name);
      const hit = results.find((r) => {
        const d = domainFromUrl(r.url);
        if (!d) return false;
        const hay = `${d} ${r.title}`.toLowerCase().replace(/[^a-z0-9 ]/g, "");
        return tokens.length > 0 && tokens.filter((t) => hay.includes(t)).length >= Math.min(2, tokens.length);
      });
      if (hit) {
        website = normalizeWebsite(hit.url);
        patch.website = website;
        patch.domain = domainFromUrl(website);
        sources.push({ url: hit.url, source: `${search.info.id}:website_match` });
      }
    }
  }

  // 2. UK registry match for companies found via map/web data.
  if (!c.registry_number && (c.country === "GB" || !c.country)) {
    const ch = await companiesHouse();
    if (ch) {
      try {
        const match = await ch.findByName(c.name);
        await recordProviderUsage("companies_house", 1);
        if (match) {
          Object.assign(patch, {
            registry_source: "companies_house", registry_number: match.registryNumber, registry_status: match.registryStatus,
            incorporated_on: match.incorporatedOn, postcode: c.postcode ?? match.postcode,
          });
          sources.push({ url: match.sourceUrl!, source: "companies_house" });
        }
      } catch (e) {
        if (e instanceof RetryableError) throw e;
      }
    }
  }

  // 3. Crawl website: home + team/contact/about pages.
  const pages: { url: string; title: string | null; text: string }[] = [];
  const emails = new Map<string, string>(); // email -> source url
  const phones = new Set<string>();
  if (website) {
    try {
      const home = await crawlPage(website);
      if (home) {
        pages.push({ url: home.finalUrl, title: home.title, text: home.text });
        home.emails.forEach((e) => emails.set(e, home.finalUrl));
        home.phones.forEach((p) => phones.add(p));
        if (!c.description && home.text) patch.description = home.text.slice(0, 500);
        for (const url of rankInternalLinks(home, 4, TEAM_PATTERNS)) {
          const p = await crawlPage(url).catch(() => null);
          if (!p) continue;
          pages.push({ url: p.finalUrl, title: p.title, text: p.text });
          p.emails.forEach((e) => { if (!emails.has(e)) emails.set(e, p.finalUrl); });
          p.phones.forEach((ph) => phones.add(ph));
        }
        patch.website_crawled_at = new Date().toISOString();
      }
    } catch (e) {
      if (e instanceof RetryableError) throw e;
      sources.push({ url: website, source: `crawl_failed: ${e instanceof Error ? e.message.slice(0, 120) : ""}` });
    }
  }
  const osmEmail = (c.raw as { email?: string | null })?.email;
  if (osmEmail) emails.set(osmEmail.toLowerCase(), sources[0]?.url ?? "openstreetmap");
  patch.sources = sources;
  if (!c.phone && phones.size) patch.phone = [...phones][0];
  await db().from("companies").update(patch).eq("id", companyId);
  const company = { ...c, ...patch } as typeof c;

  // 4. Decision-makers: registry officers + people named on the website.
  const people: { fullName: string; title: string | null; source: string; sourceUrl: string | null; confidence: number }[] = [];
  for (const p of await personDiscoveryProviders()) {
    try {
      const r = await p.findPeople({ name: company.name, domain: company.domain, website: company.website, registrySource: company.registry_source, registryNumber: company.registry_number });
      if (company.registry_number) await recordProviderUsage(p.info.id, 1);
      people.push(...r.slice(0, 6).map((x) => ({ fullName: x.fullName, title: x.title ?? null, source: x.source, sourceUrl: x.sourceUrl ?? null, confidence: x.confidence })));
    } catch (e) {
      if (e instanceof RetryableError) throw e;
    }
  }
  const teamPage = pages.find((p) => /(team|people|leadership|management|staff|meet|about|director)/i.test(p.url)) ?? null;
  if (teamPage && teamPage.text.length > 200) {
    try {
      const { output } = await runStructured({
        agent: "person_extractor",
        businessId,
        jobId: job.id,
        system: PEOPLE_EXTRACTOR_SYSTEM,
        user: `Company: ${company.name}\nPage: ${teamPage.url}\n\n${teamPage.text.slice(0, 12000)}`,
        schema: PeopleExtractionSchema,
        maxTokens: 2000,
        summary: `People on ${teamPage.url}`,
      });
      const pageText = teamPage.text.toLowerCase();
      for (const person of output.people.slice(0, 10)) {
        // Deterministic guard: the name must literally appear on the page.
        if (!person.full_name.trim() || !pageText.includes(person.full_name.toLowerCase().trim())) continue;
        if (person.full_name.trim().split(/\s+/).length < 2) continue;
        people.push({ fullName: person.full_name.trim(), title: person.title, source: "website", sourceUrl: teamPage.url, confidence: 0.8 });
      }
    } catch (e) {
      if (e instanceof RetryableError) throw e; // AI unavailable: keep registry people only
    }
  }

  const dmIds: { id: string; first: string; last: string; title: string | null }[] = [];
  for (const p of people) {
    const parts = splitName(p.fullName);
    const existing = await db().from("decision_makers").select("id").eq("business_id", businessId).eq("company_id", companyId).ilike("full_name", parts.display.replace(/[%_]/g, "")).maybeSingle();
    let id = existing.data?.id as string | undefined;
    if (!id) {
      const r = await db().from("decision_makers").insert({
        business_id: businessId, company_id: companyId, full_name: parts.display, first_name: parts.first, last_name: parts.last,
        title: p.title, source: p.source, source_url: p.sourceUrl, confidence: p.confidence,
      }).select("id").single();
      id = r.data?.id;
    }
    if (id && !dmIds.some((d) => d.id === id)) dmIds.push({ id, first: parts.first.toLowerCase(), last: parts.last.toLowerCase(), title: p.title });
  }

  // 5. Contacts from public pages. Only emails actually published; never guessed.
  const newContactIds: string[] = [];
  const contactFor = new Map<string, string>(); // dm id -> contact id
  let genericContactId: string | null = null;
  for (const [email, url] of emails) {
    if (!isValidEmailSyntax(email)) continue;
    const dom = emailDomain(email);
    const onCompanyDomain = company.domain ? dom === company.domain || dom.endsWith(`.${company.domain}`) : false;
    const freeMail = /^(gmail|googlemail|outlook|hotmail|yahoo|icloud|aol|live|btinternet|sky|protonmail)\./.test(dom);
    if (!onCompanyDomain && !freeMail) continue; // skip agency/vendor addresses found on the page
    const local = email.split("@")[0];
    const dm = dmIds.find((d) => d.first && (local === d.first || local.startsWith(`${d.first}.`) || local === `${d.first}${d.last}` || local === `${d.first[0]}${d.last}` || local === `${d.first}.${d.last}`));
    const generic = isGenericEmail(email);
    const r = await db().from("contacts").insert({
      business_id: businessId, company_id: companyId, decision_maker_id: dm?.id ?? null, contact_type: "email", value: email,
      is_generic: generic, source: "website", source_url: url, confidence: dm ? 0.85 : generic ? 0.7 : 0.6,
    }).select("id").single();
    if (r.data) {
      newContactIds.push(r.data.id);
      if (dm) contactFor.set(dm.id, r.data.id);
      else if (!genericContactId) genericContactId = r.data.id;
    }
  }
  if (company.phone) {
    await db().from("contacts").insert({ business_id: businessId, company_id: companyId, contact_type: "phone", value: company.phone, source: company.discovery_source, confidence: 0.7 });
  }

  // 6. Optional paid enrichment for the most senior person without an email (only if approved).
  const enrich = await enrichmentProvider();
  if (enrich && company.domain) {
    const target = dmIds.find((d) => !contactFor.has(d.id) && d.first && d.last);
    if (target) {
      try {
        const found = await enrich.findEmail({ firstName: target.first, lastName: target.last, domain: company.domain });
        await recordProviderUsage(enrich.info.id, 1);
        if (found) {
          const r = await db().from("contacts").insert({
            business_id: businessId, company_id: companyId, decision_maker_id: target.id, contact_type: "email", value: found.email,
            is_generic: false, source: found.source, source_url: found.sourceUrl, confidence: found.confidence,
            verification_status: found.providerVerification ?? "unverified",
          }).select("id").single();
          if (r.data) { newContactIds.push(r.data.id); contactFor.set(target.id, r.data.id); }
        }
      } catch (e) {
        if (e instanceof RetryableError) throw e;
      }
    }
  }

  // 7. Leads: one per decision-maker; otherwise one company-level lead.
  const leadIds: string[] = [];
  const makeLead = async (dmId: string | null, contactId: string | null) => {
    const r = await db().from("leads").upsert({
      business_id: businessId, company_id: companyId, decision_maker_id: dmId, primary_contact_id: contactId, icp_segment_id: company.icp_segment_id,
    }, { onConflict: "business_id,company_id,decision_maker_id" }).select("id").single();
    if (r.data) leadIds.push(r.data.id);
  };
  if (dmIds.length) {
    for (const d of dmIds.slice(0, 3)) await makeLead(d.id, contactFor.get(d.id) ?? genericContactId);
  } else {
    await makeLead(null, genericContactId);
  }

  for (const id of newContactIds) await enqueue({ type: "contact.verify", businessId, payload: { contact_id: id }, idempotencyKey: `verify:${id}`, parentJobId: job.id });
  for (const id of leadIds) await enqueue({ type: "lead.score", businessId, payload: { lead_id: id }, parentJobId: job.id, runAt: new Date(Date.now() + 60_000) });

  return { kind: "done", result: { website: Boolean(website), pages: pages.length, people: dmIds.length, emails: newContactIds.length, leads: leadIds.length } };
}

// ---------------------------------------------------------------------------
// contact.verify and lead.score
// ---------------------------------------------------------------------------

export async function verifyContact(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const contact = must(await db().from("contacts").select("*").eq("id", String(job.payload.contact_id)).eq("business_id", businessId).single(), "contact");
  if (contact.contact_type !== "email") return { kind: "done" };
  if (["valid", "invalid"].includes(contact.verification_status) && !job.payload.force) return { kind: "done", result: { skipped: true } };
  const v = await verificationProvider();
  const r = await v.verify(contact.value);
  if (v.info.cost !== "free") await recordProviderUsage(v.info.id, 1);
  await db().from("contact_verifications").insert({ business_id: businessId, contact_id: contact.id, provider: r.provider, status: r.status, sub_status: r.subStatus ?? null, raw: (r.raw ?? {}) as object });
  await db().from("contacts").update({ verification_status: r.status, verified_at: new Date().toISOString() }).eq("id", contact.id);
  const leads = await db().from("leads").select("id").eq("primary_contact_id", contact.id);
  for (const l of leads.data ?? []) await enqueue({ type: "lead.score", businessId, payload: { lead_id: l.id }, idempotencyKey: `score:${l.id}:${r.status}` });
  return { kind: "done", result: { status: r.status, provider: r.provider } };
}

export async function scoreLeadJob(job: Job): Promise<JobOutcome> {
  const businessId = job.business_id!;
  const leadId = String(job.payload.lead_id);
  const result = await computeAndSaveScore(businessId, leadId);
  return { kind: "done", result };
}

export async function computeAndSaveScore(businessId: string, leadId: string) {
  const lead = must(await db().from("leads").select("*").eq("id", leadId).eq("business_id", businessId).single(), "lead");
  const [company, dm, contact, research, biz] = await Promise.all([
    db().from("companies").select("*").eq("id", lead.company_id).single(),
    lead.decision_maker_id ? db().from("decision_makers").select("title").eq("id", lead.decision_maker_id).single() : Promise.resolve({ data: null }),
    lead.primary_contact_id ? db().from("contacts").select("contact_type, is_generic, verification_status").eq("id", lead.primary_contact_id).single() : Promise.resolve({ data: null }),
    db().from("prospect_research").select("opportunities, sufficient_information").eq("lead_id", leadId).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db().from("businesses").select("target_countries").eq("id", businessId).single(),
  ]);
  const segId = lead.icp_segment_id ?? company.data?.icp_segment_id;
  const seg = segId ? (await db().from("icp_segments").select("*").eq("id", segId).single()).data : null;
  const co = company.data!;
  const raw = (co.raw ?? {}) as { sic_codes?: string[] };
  const opps = ((research.data?.opportunities as { evidence_url: string | null }[]) ?? []).filter((o) => o.evidence_url).length;
  const { total, breakdown } = scoreLead({
    company: {
      name: co.name, industry: co.industry, description: co.description, city: co.city, country: co.country, company_size: co.company_size,
      employee_count: co.employee_count, website: co.website, registry_status: co.registry_status, sic_codes: raw.sic_codes ?? [],
      osm_category: co.discovery_source === "overpass" ? co.industry : null, website_crawled: Boolean(co.website_crawled_at),
    },
    segment: seg ? {
      industry: seg.industry, geography: seg.geography, company_size: seg.company_size, decision_maker_titles: seg.decision_maker_titles ?? [],
      search_keywords: seg.search_keywords ?? [], sic_codes: seg.sic_codes ?? [], osm_values: ((seg.osm_tags as { value: string }[]) ?? []).map((t) => t.value),
    } : null,
    targetCountries: biz.data?.target_countries ?? [],
    decisionMaker: dm.data ? { title: (dm.data as { title: string | null }).title } : null,
    contact: contact.data as { type: "email" | "phone"; is_generic: boolean; verification_status: string } | null
      ? { type: (contact.data as { contact_type: "email" | "phone" }).contact_type, is_generic: (contact.data as { is_generic: boolean }).is_generic, verification_status: (contact.data as { verification_status: string }).verification_status }
      : null,
    research: research.data ? { researched: true, evidencedOpportunities: opps, sufficient: research.data.sufficient_information } : null,
  });
  await db().from("lead_scores").insert({ business_id: businessId, lead_id: leadId, icp_segment_id: segId, total, breakdown, model_version: SCORING_VERSION });
  await db().from("leads").update({ score: total, scored_at: new Date().toISOString() }).eq("id", leadId);
  const fit = breakdown.filter((f) => ["Industry fit", "Location", "Company size"].includes(f.factor));
  const icpMatch = Math.round((fit.reduce((s, f) => s + f.score, 0) / fit.reduce((s, f) => s + f.max, 0)) * 100);
  await db().from("companies").update({ icp_match: icpMatch }).eq("id", co.id);
  return { total, icp_match: icpMatch };
}
