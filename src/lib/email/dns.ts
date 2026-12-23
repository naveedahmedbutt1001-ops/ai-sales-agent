import "server-only";
import { promises as dns } from "node:dns";

export type DnsCheck = {
  domain: string;
  checked_at: string;
  mx: { ok: boolean; hosts: string[] };
  spf: { ok: boolean; record: string | null; note: string };
  dkim: { ok: boolean; selectors: string[]; note: string };
  dmarc: { ok: boolean; record: string | null; policy: string | null; note: string };
};

// Common DKIM selectors. DKIM keys live at <selector>._domainkey.<domain>, and the selector is
// chosen by the mail provider, so we can only look for the usual ones.
const DKIM_SELECTORS = ["hostingermail-a", "hostingermail-b", "hostingermail-c", "hostingermail1", "hostingermail2", "google", "selector1", "selector2", "default", "dkim", "mail", "k1", "s1", "s2"];

async function txt(name: string): Promise<string[]> {
  try {
    return (await dns.resolveTxt(name)).map((parts) => parts.join(""));
  } catch {
    return [];
  }
}

async function cnameOrTxt(name: string): Promise<boolean> {
  const t = await txt(name);
  if (t.some((r) => /v=DKIM1|k=rsa|p=/i.test(r))) return true;
  try {
    return (await dns.resolveCname(name)).length > 0;
  } catch {
    return false;
  }
}

/** Looks up MX, SPF, DKIM and DMARC for a sending domain. Read-only public DNS queries. */
export async function checkDomain(domain: string): Promise<DnsCheck> {
  const d = domain.toLowerCase().trim();
  let mxHosts: string[] = [];
  try {
    mxHosts = (await dns.resolveMx(d)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
  } catch { /* none */ }

  const spfRecs = (await txt(d)).filter((r) => /^v=spf1/i.test(r));
  const spf = spfRecs[0] ?? null;
  const spfNote = !spf ? "No SPF record. Add one from your mail provider (Hostinger: v=spf1 include:_spf.mail.hostinger.com ~all)."
    : spfRecs.length > 1 ? "More than one SPF record: receivers treat this as an error. Merge them into one."
    : /[~-]all\s*$/i.test(spf) ? "SPF found." : "SPF found but it does not end in ~all or -all.";

  const found: string[] = [];
  await Promise.all(DKIM_SELECTORS.map(async (s) => { if (await cnameOrTxt(`${s}._domainkey.${d}`)) found.push(s); }));

  const dmarcRec = (await txt(`_dmarc.${d}`)).find((r) => /^v=DMARC1/i.test(r)) ?? null;
  const policy = dmarcRec?.match(/;\s*p=(\w+)/i)?.[1]?.toLowerCase() ?? null;

  return {
    domain: d,
    checked_at: new Date().toISOString(),
    mx: { ok: mxHosts.length > 0, hosts: mxHosts.slice(0, 4) },
    spf: { ok: Boolean(spf) && spfRecs.length === 1, record: spf, note: spfNote },
    dkim: {
      ok: found.length > 0, selectors: found.sort(),
      note: found.length ? `DKIM key found (${found.sort().join(", ")}).` : "No DKIM key found at the usual selectors. Turn DKIM on in your mail provider's DNS settings, or check it with your provider if it uses a custom selector.",
    },
    dmarc: {
      ok: Boolean(dmarcRec), record: dmarcRec, policy,
      note: !dmarcRec ? "No DMARC record. Start with: v=DMARC1; p=none; rua=mailto:you@yourdomain" : `DMARC found (policy ${policy ?? "unknown"}).`,
    },
  };
}
