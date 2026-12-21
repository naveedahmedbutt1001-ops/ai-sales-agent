import { resolveMx } from "node:dns/promises";
import { httpJson } from "@/lib/providers/http";
import { isValidEmailSyntax, emailDomain } from "@/lib/normalize";
import type { ContactEnrichmentProvider, EmailVerificationProvider, FoundEmail, ProviderInfo, VerificationResult, VerificationStatus } from "@/lib/providers/types";

export const dnsCheckInfo: ProviderInfo = {
  id: "builtin_dns",
  label: "Built-in syntax + MX check",
  kinds: ["email_verification"],
  cost: "free",
  docsUrl: "https://nodejs.org/api/dns.html",
  notes: "Checks syntax and that the domain accepts mail (MX). Does NOT confirm the mailbox exists; results are labelled 'mx_found', never 'valid'.",
};

/** Free deterministic pre-check. Never reports a mailbox as verified. */
export class DnsCheck implements EmailVerificationProvider {
  info = dnsCheckInfo;
  async verify(email: string): Promise<VerificationResult> {
    if (!isValidEmailSyntax(email)) return { email, status: "syntax_invalid", provider: this.info.id };
    try {
      const mx = await resolveMx(emailDomain(email));
      return { email, status: mx.length ? "mx_found" : "no_mx", provider: this.info.id, raw: { mx: mx.slice(0, 5) } };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOTFOUND" || code === "ENODATA") return { email, status: "no_mx", provider: this.info.id, subStatus: code };
      return { email, status: "unknown", provider: this.info.id, subStatus: code ?? "dns_error" };
    }
  }
}

export const zeroBounceInfo: ProviderInfo = {
  id: "zerobounce",
  label: "ZeroBounce verification",
  kinds: ["email_verification"],
  cost: "paid",
  envKey: "ZEROBOUNCE_API_KEY",
  docsUrl: "https://www.zerobounce.net/docs/email-validation-api-quickstart/",
  notes: "Real mailbox verification. Free monthly allowance is small; further checks cost credits. Disabled until you approve it.",
};

export class ZeroBounce implements EmailVerificationProvider {
  info = zeroBounceInfo;
  constructor(private apiKey: string) {}
  async verify(email: string): Promise<VerificationResult> {
    const r = await httpJson<{ status?: string; sub_status?: string; error?: string }>(
      `https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(this.apiKey)}&email=${encodeURIComponent(email)}&ip_address=`,
    );
    if (r.error) throw new Error(`ZeroBounce: ${r.error}`);
    const map: Record<string, VerificationStatus> = {
      valid: "valid", invalid: "invalid", "catch-all": "catch_all", unknown: "unknown",
      spamtrap: "invalid", abuse: "risky", do_not_mail: "risky",
    };
    return { email, status: map[r.status ?? "unknown"] ?? "unknown", subStatus: r.sub_status ?? null, provider: this.info.id, raw: r };
  }
}

export const hunterInfo: ProviderInfo = {
  id: "hunter",
  label: "Hunter (email finder + verifier)",
  kinds: ["contact_enrichment", "email_verification"],
  cost: "paid",
  envKey: "HUNTER_API_KEY",
  docsUrl: "https://hunter.io/api-documentation/v2",
  notes: "Free plan: 50 credits/month shared by finder and verifier; paid plans beyond that. Disabled until you approve it.",
};

export class Hunter implements ContactEnrichmentProvider, EmailVerificationProvider {
  info = hunterInfo;
  constructor(private apiKey: string) {}

  async findEmail(input: { firstName: string; lastName: string; domain: string }): Promise<FoundEmail | null> {
    const p = new URLSearchParams({ domain: input.domain, first_name: input.firstName, last_name: input.lastName, api_key: this.apiKey });
    const r = await httpJson<{ data?: { email?: string | null; score?: number; verification?: { status?: string } ; sources?: { uri: string }[] } }>(
      `https://api.hunter.io/v2/email-finder?${p}`);
    if (!r.data?.email) return null;
    const vmap: Record<string, VerificationStatus> = { valid: "valid", invalid: "invalid", accept_all: "catch_all", unknown: "unknown" };
    return {
      email: r.data.email.toLowerCase(),
      confidence: Math.max(0, Math.min(1, (r.data.score ?? 0) / 100)),
      source: "hunter",
      sourceUrl: r.data.sources?.[0]?.uri ?? null,
      providerVerification: r.data.verification?.status ? vmap[r.data.verification.status] ?? "unknown" : null,
    };
  }

  async verify(email: string): Promise<VerificationResult> {
    const r = await httpJson<{ data?: { status?: string; result?: string } }>(
      `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(email)}&api_key=${encodeURIComponent(this.apiKey)}`);
    const byStatus: Record<string, VerificationStatus> = {
      valid: "valid", invalid: "invalid", accept_all: "catch_all", disposable: "risky", unknown: "unknown",
    };
    const byResult: Record<string, VerificationStatus> = { deliverable: "valid", undeliverable: "invalid", risky: "risky" };
    const status = byStatus[r.data?.status ?? ""] ?? byResult[r.data?.result ?? ""] ?? "unknown";
    return { email, status, subStatus: r.data?.result ?? null, provider: this.info.id, raw: r.data };
  }
}
