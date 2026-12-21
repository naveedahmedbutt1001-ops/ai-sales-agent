import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { db } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { getSettings, type AgentName, type ModelTier } from "@/lib/settings";
import { estimateCostUsd } from "@/lib/ai/pricing";
import { BlockedError, ConfigurationRequiredError, RetryableError } from "@/lib/errors";
import { sha256 } from "@/lib/crypto";

let client: Anthropic | null = null;

export function claudeConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export function anthropic(): Anthropic {
  const key = env().ANTHROPIC_API_KEY;
  if (!key) throw new ConfigurationRequiredError("anthropic", "ANTHROPIC_API_KEY is not set");
  if (!client) client = new Anthropic({ apiKey: key, maxRetries: 2, timeout: 100_000 });
  return client;
}

const EFFORT_BY_TIER: Record<ModelTier, "low" | "medium" | "high"> = {
  complex: "high",
  standard: "medium",
  light: "low",
};

/** Models whose refusals can be rescued by server-side fallbacks ("default" routing). */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5"]);

function monthStartIso(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

/** Sum of AI spend this calendar month (UTC), globally and for one business. */
export async function monthlySpend(businessId?: string | null) {
  const since = monthStartIso();
  const all = await db().from("agent_runs").select("cost_usd, business_id").gte("created_at", since);
  if (all.error) throw new Error(all.error.message);
  const rows = all.data ?? [];
  const total = rows.reduce((s, r) => s + Number(r.cost_usd), 0);
  const business = businessId ? rows.filter((r) => r.business_id === businessId).reduce((s, r) => s + Number(r.cost_usd), 0) : 0;
  return { total, business };
}

export async function assertBudget(businessId: string | null | undefined, globalLimit: number) {
  const spend = await monthlySpend(businessId);
  if (spend.total >= globalLimit) {
    throw new BlockedError(`Monthly AI budget reached ($${spend.total.toFixed(2)} of $${globalLimit.toFixed(2)})`, "ai_budget");
  }
  if (businessId) {
    const b = await db().from("businesses").select("monthly_ai_budget_usd").eq("id", businessId).single();
    const limit = b.data?.monthly_ai_budget_usd != null ? Number(b.data.monthly_ai_budget_usd) : null;
    if (limit != null && spend.business >= limit) {
      throw new BlockedError(`Business AI budget reached ($${spend.business.toFixed(2)} of $${limit.toFixed(2)})`, "ai_budget");
    }
  }
}

export type StructuredCall<S extends z.ZodType> = {
  agent: AgentName;
  businessId?: string | null;
  jobId?: string | null;
  /** Stable instructions. Kept byte-identical across calls so prompt caching works. */
  system: string;
  /** Variable content for this call. */
  user: string;
  schema: S;
  maxTokens?: number;
  /** Reuse a previous identical result (same agent + input) within the research cache window. */
  reuseCached?: boolean;
  summary?: string;
};

export type StructuredResult<T> = { output: T; runId: string; cached: boolean; model: string; costUsd: number };

/**
 * One structured Claude call with: model routing by task tier, budget guard,
 * duplicate-call cache, prompt caching, refusal fallbacks and usage logging.
 */
export async function runStructured<S extends z.ZodType>(call: StructuredCall<S>): Promise<StructuredResult<z.infer<S>>> {
  const settings = await getSettings();
  const tier = settings.task_tiers[call.agent] ?? "standard";
  const model = settings.models[tier];
  const inputHash = sha256(`${call.agent}\n${model}\n${call.system}\n${call.user}`);

  if (call.reuseCached !== false) {
    const since = new Date(Date.now() - settings.research_cache_days * 86400_000).toISOString();
    const prior = await db()
      .from("agent_runs")
      .select("id, output, model")
      .eq("agent", call.agent)
      .eq("input_hash", inputHash)
      .eq("status", "completed")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (prior.data?.output) {
      const parsed = call.schema.safeParse(prior.data.output);
      if (parsed.success) return { output: parsed.data, runId: prior.data.id, cached: true, model: prior.data.model, costUsd: 0 };
    }
  }

  await assertBudget(call.businessId, settings.monthly_ai_budget_usd);

  const run = await db()
    .from("agent_runs")
    .insert({
      business_id: call.businessId ?? null,
      job_id: call.jobId ?? null,
      agent: call.agent,
      model,
      status: "running",
      input_hash: inputHash,
      request_summary: call.summary?.slice(0, 500) ?? null,
    })
    .select("id")
    .single();
  if (run.error) throw new Error(run.error.message);
  const runId = run.data.id as string;
  const started = Date.now();

  try {
    const useFallbacks = FALLBACK_MODELS.has(model);
    const response = await anthropic().beta.messages.parse({
      model,
      max_tokens: Math.min(call.maxTokens ?? settings.max_output_tokens, settings.max_output_tokens),
      ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      output_config: { effort: EFFORT_BY_TIER[tier], format: betaZodOutputFormat(call.schema) },
      system: [{ type: "text", text: call.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: call.user }],
    });

    const usage = response.usage;
    const cost = estimateCostUsd(response.model ?? model, usage);
    const base = {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_read_tokens: usage.cache_read_input_tokens ?? 0,
      cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
      cost_usd: cost,
      duration_ms: Date.now() - started,
      model: response.model ?? model,
    };

    if (response.stop_reason === "refusal") {
      await db().from("agent_runs").update({ ...base, status: "refused", error: response.stop_details?.explanation ?? "refused" }).eq("id", runId);
      throw new BlockedError("Claude declined this request", "refusal");
    }
    if (response.stop_reason === "max_tokens") {
      await db().from("agent_runs").update({ ...base, status: "failed", error: "max_tokens reached" }).eq("id", runId);
      throw new RetryableError("Claude output hit the max token limit; raise max_output_tokens in Settings");
    }
    const output = response.parsed_output;
    if (output == null) {
      await db().from("agent_runs").update({ ...base, status: "failed", error: "unparseable output" }).eq("id", runId);
      throw new RetryableError("Claude returned output that did not match the schema");
    }
    await db().from("agent_runs").update({ ...base, status: "completed", output }).eq("id", runId);
    return { output, runId, cached: false, model: base.model, costUsd: cost };
  } catch (e) {
    if (e instanceof BlockedError || e instanceof RetryableError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    await db().from("agent_runs").update({ status: "failed", error: msg.slice(0, 2000), duration_ms: Date.now() - started }).eq("id", runId);
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      throw new ConfigurationRequiredError("anthropic", `Claude API key rejected: ${msg}`);
    }
    if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
      throw new RetryableError(`Claude API temporary error: ${msg}`, 60);
    }
    if (e instanceof Anthropic.BadRequestError) {
      throw new BlockedError(`Claude rejected the request: ${msg}`, "bad_request");
    }
    throw e;
  }
}
