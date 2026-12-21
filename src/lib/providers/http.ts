import { RetryableError } from "@/lib/errors";

export const USER_AGENT = `PersonalSalesAgent/1.0 (+${process.env.APP_URL ?? "https://localhost"})`;

/** fetch with timeout; 429/5xx become RetryableError so the job queue backs off. */
export async function httpJson<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 25_000);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(init.headers ?? {}) },
    });
  } catch (e) {
    throw new RetryableError(`Network error calling ${new URL(url).host}: ${e instanceof Error ? e.message : e}`);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get("retry-after"));
    throw new RetryableError(`${new URL(url).host} returned ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra : undefined);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${new URL(url).host} returned ${res.status}: ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}
