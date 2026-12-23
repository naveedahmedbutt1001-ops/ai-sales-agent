import "server-only";
import { z } from "zod";

/**
 * Server-side environment. Values are read lazily so that a missing optional
 * integration key never breaks the build; required keys fail loudly at use.
 */
const schema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(10),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(10),
  OWNER_EMAIL: z.string().email(),
  APP_URL: z.string().url(),
  ENCRYPTION_KEY: z.string().min(32, "ENCRYPTION_KEY must be 32+ chars (use: openssl rand -base64 32)"),
  CRON_SECRET: z.string().min(24, "CRON_SECRET must be 24+ chars"),
  ANTHROPIC_API_KEY: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_CLIENT_ID: z.string().optional(),
  MICROSOFT_CLIENT_SECRET: z.string().optional(),
  GMAIL_PUBSUB_TOPIC: z.string().optional(),
  GMAIL_PUSH_SECRET: z.string().optional(),
  COMPANIES_HOUSE_API_KEY: z.string().optional(),
  TAVILY_API_KEY: z.string().optional(),
  FIRECRAWL_API_KEY: z.string().optional(),
  HUNTER_API_KEY: z.string().optional(),
  ZEROBOUNCE_API_KEY: z.string().optional(),
  OVERPASS_API_URL: z.string().url().optional(),
  NOMINATIM_API_URL: z.string().url().optional(),
  CONTACT_EMAIL_FOR_APIS: z.string().email().optional(),
  JOB_BATCH_SIZE: z.coerce.number().int().min(1).max(50).optional(),
  JOB_TIME_BUDGET_MS: z.coerce.number().int().min(5000).max(110000).optional(),
});

export type Env = z.infer<typeof schema>;

/** Blank values (e.g. copied from .env.example) count as "not set". */
function cleaned() {
  return Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== "").map(([k, v]) => [k, v!.trim()]));
}

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(cleaned());
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid server environment: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Non-throwing check used by the Integrations page and health endpoint. */
export function envStatus() {
  const r = schema.safeParse(cleaned());
  return r.success ? { ok: true as const, missing: [] as string[] } : {
    ok: false as const,
    missing: r.error.issues.map((i) => i.path.join(".")),
  };
}
