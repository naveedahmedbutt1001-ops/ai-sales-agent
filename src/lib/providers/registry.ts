import "server-only";
import { db } from "@/lib/supabase/admin";
import { decrypt, encrypt } from "@/lib/crypto";
import { env } from "@/lib/env";
import { BlockedError } from "@/lib/errors";
import { CompaniesHouse, companiesHouseInfo } from "@/lib/providers/companies-house";
import { Overpass, overpassInfo } from "@/lib/providers/overpass";
import { BuiltinCrawler, builtinCrawlerInfo } from "@/lib/providers/builtin-crawler";
import { Tavily, tavilyInfo } from "@/lib/providers/tavily";
import { Firecrawl, firecrawlInfo } from "@/lib/providers/firecrawl";
import { DnsCheck, dnsCheckInfo, Hunter, hunterInfo, ZeroBounce, zeroBounceInfo } from "@/lib/providers/verification";
import type {
  CompanyDiscoveryProvider, ContactEnrichmentProvider, EmailVerificationProvider, PersonDiscoveryProvider,
  ProviderInfo, WebSearchProvider, WebsiteCrawlingProvider,
} from "@/lib/providers/types";

export const PROVIDERS: ProviderInfo[] = [
  companiesHouseInfo, overpassInfo, builtinCrawlerInfo, dnsCheckInfo, tavilyInfo, firecrawlInfo, hunterInfo, zeroBounceInfo,
];

/** Default monthly request caps keep keyed free tiers inside their free allowance. */
export const DEFAULT_MONTHLY_CAPS: Record<string, number | null> = {
  companies_house: null, overpass: null, builtin_crawler: null, builtin_dns: null,
  tavily: 900, firecrawl: 900, hunter: 45, zerobounce: 90,
};

type Row = {
  id: string; provider: string; enabled: boolean; approved_at: string | null; status: string;
  encrypted_secret: string | null; config: Record<string, unknown>; sync_state: Record<string, unknown>;
};

export type ProviderState = {
  info: ProviderInfo;
  keySource: "database" | "environment" | "not_required" | null;
  enabled: boolean;
  approved: boolean;
  usable: boolean;
  status: "active" | "requires_configuration" | "disabled" | "awaiting_approval";
  monthlyCap: number | null;
  usedThisMonth: number;
  reason: string | null;
};

const monthKey = () => new Date().toISOString().slice(0, 7);

async function loadRows(): Promise<Map<string, Row>> {
  const res = await db().from("integrations").select("id, provider, enabled, approved_at, status, encrypted_secret, config, sync_state").eq("kind", "api_key");
  if (res.error) throw new Error(res.error.message);
  return new Map((res.data as Row[]).map((r) => [r.provider, r]));
}

function keyFor(info: ProviderInfo, row: Row | undefined): { key: string | null; source: ProviderState["keySource"] } {
  if (!info.envKey) return { key: null, source: "not_required" };
  if (row?.encrypted_secret) {
    try {
      return { key: decrypt(row.encrypted_secret, env().ENCRYPTION_KEY), source: "database" };
    } catch {
      return { key: null, source: null };
    }
  }
  const v = process.env[info.envKey];
  return v ? { key: v, source: "environment" } : { key: null, source: null };
}

function stateFor(info: ProviderInfo, row: Row | undefined): ProviderState & { key: string | null } {
  const { key, source } = keyFor(info, row);
  const configured = source === "not_required" || Boolean(key);
  const explicitlyDisabled = row ? row.config?.disabled_by_owner === true : false;
  // Free and free-tier providers are on by default once configured; paid ones need explicit approval.
  const enabled = info.cost === "paid" ? Boolean(row?.enabled) : !explicitlyDisabled;
  const approved = info.cost === "paid" ? Boolean(row?.approved_at) : true;
  const cap = (row?.config?.monthly_cap as number | null | undefined) ?? DEFAULT_MONTHLY_CAPS[info.id] ?? null;
  const usage = (row?.sync_state?.usage as Record<string, number> | undefined)?.[monthKey()] ?? 0;
  let status: ProviderState["status"] = "active";
  let reason: string | null = null;
  if (!configured) { status = "requires_configuration"; reason = `Set ${info.envKey} or save a key in Integrations`; }
  else if (!enabled) { status = "disabled"; reason = "Disabled"; }
  else if (!approved) { status = "awaiting_approval"; reason = "Paid provider: approve it in Integrations before use"; }
  else if (cap != null && usage >= cap) { status = "disabled"; reason = `Monthly cap reached (${usage}/${cap})`; }
  return { info, key, keySource: source, enabled, approved, usable: status === "active", status, monthlyCap: cap, usedThisMonth: usage, reason };
}

export async function providerStates(): Promise<ProviderState[]> {
  const rows = await loadRows();
  return PROVIDERS.map((p) => {
    const { key: _key, ...s } = stateFor(p, rows.get(p.id));
    void _key;
    return s;
  });
}

/** Count usage against the monthly cap. */
export async function recordProviderUsage(providerId: string, units = 1) {
  const rows = await loadRows();
  const row = rows.get(providerId);
  const mk = monthKey();
  if (!row) {
    await db().from("integrations").insert({
      provider: providerId, kind: "api_key", status: "active", enabled: true,
      sync_state: { usage: { [mk]: units } },
    });
    return;
  }
  const usage = { ...((row.sync_state?.usage as Record<string, number>) ?? {}) };
  usage[mk] = (usage[mk] ?? 0) + units;
  await db().from("integrations").update({ sync_state: { ...row.sync_state, usage } }).eq("id", row.id);
}

export async function saveProviderKey(providerId: string, apiKey: string | null) {
  const info = PROVIDERS.find((p) => p.id === providerId);
  if (!info?.envKey) throw new Error("This provider does not take an API key");
  const rows = await loadRows();
  const row = rows.get(providerId);
  const encrypted_secret = apiKey ? encrypt(apiKey.trim(), env().ENCRYPTION_KEY) : null;
  const status = apiKey ? (info.cost === "paid" ? "pending_approval" : "active") : "requires_configuration";
  if (row) {
    await db().from("integrations").update({ encrypted_secret, status, is_paid: info.cost === "paid" }).eq("id", row.id);
  } else {
    await db().from("integrations").insert({ provider: providerId, kind: "api_key", encrypted_secret, status, is_paid: info.cost === "paid", enabled: info.cost !== "paid" });
  }
}

export async function setProviderEnabled(providerId: string, enabled: boolean, approvePaid: boolean) {
  const info = PROVIDERS.find((p) => p.id === providerId);
  if (!info) throw new Error("Unknown provider");
  if (info.cost === "paid" && enabled && !approvePaid) throw new BlockedError("Paid providers need explicit approval", "approval_required");
  const rows = await loadRows();
  const row = rows.get(providerId);
  const patch = {
    enabled,
    approved_at: info.cost === "paid" ? (enabled ? new Date().toISOString() : null) : null,
    config: { ...(row?.config ?? {}), disabled_by_owner: !enabled },
    is_paid: info.cost === "paid",
  };
  if (row) await db().from("integrations").update(patch).eq("id", row.id);
  else await db().from("integrations").insert({ provider: providerId, kind: "api_key", status: "active", ...patch });
}

export async function setProviderCap(providerId: string, cap: number | null) {
  const rows = await loadRows();
  const row = rows.get(providerId);
  if (row) await db().from("integrations").update({ config: { ...row.config, monthly_cap: cap } }).eq("id", row.id);
  else await db().from("integrations").insert({ provider: providerId, kind: "api_key", status: "active", enabled: true, config: { monthly_cap: cap } });
}

async function usable(id: string) {
  const rows = await loadRows();
  const info = PROVIDERS.find((p) => p.id === id)!;
  return stateFor(info, rows.get(id));
}

export async function companyDiscoveryProviders(): Promise<CompanyDiscoveryProvider[]> {
  const out: CompanyDiscoveryProvider[] = [];
  const ch = await usable("companies_house");
  if (ch.usable && ch.key) out.push(new CompaniesHouse(ch.key));
  const op = await usable("overpass");
  if (op.usable) out.push(new Overpass());
  return out;
}

export async function companiesHouse(): Promise<CompaniesHouse | null> {
  const ch = await usable("companies_house");
  return ch.usable && ch.key ? new CompaniesHouse(ch.key) : null;
}

export async function personDiscoveryProviders(): Promise<PersonDiscoveryProvider[]> {
  const ch = await companiesHouse();
  return ch ? [ch] : [];
}

export async function webSearchProvider(): Promise<WebSearchProvider | null> {
  const t = await usable("tavily");
  if (t.usable && t.key) return new Tavily(t.key);
  const f = await usable("firecrawl");
  if (f.usable && f.key) return new Firecrawl(f.key);
  return null;
}

/** Built-in reader first (free); Firecrawl as a fallback for JavaScript-heavy sites. */
export async function crawlers(): Promise<WebsiteCrawlingProvider[]> {
  const out: WebsiteCrawlingProvider[] = [];
  const b = await usable("builtin_crawler");
  if (b.usable) out.push(new BuiltinCrawler());
  const f = await usable("firecrawl");
  if (f.usable && f.key) out.push(new Firecrawl(f.key));
  const t = await usable("tavily");
  if (t.usable && t.key) out.push(new Tavily(t.key));
  return out;
}

export async function enrichmentProvider(): Promise<ContactEnrichmentProvider | null> {
  const h = await usable("hunter");
  return h.usable && h.key ? new Hunter(h.key) : null;
}

/** Real verifier if one is approved, otherwise the free DNS check. */
export async function verificationProvider(): Promise<EmailVerificationProvider> {
  const z = await usable("zerobounce");
  if (z.usable && z.key) return new ZeroBounce(z.key);
  const h = await usable("hunter");
  if (h.usable && h.key) return new Hunter(h.key);
  return new DnsCheck();
}
