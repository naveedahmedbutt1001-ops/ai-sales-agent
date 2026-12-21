import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { ownerOrNull } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { anthropic, assertBudget } from "@/lib/ai/claude";
import { estimateCostUsd } from "@/lib/ai/pricing";
import { COMMAND_SYSTEM } from "@/lib/ai/prompts";
import { getSettings } from "@/lib/settings";
import { TOOLS, toolDefinitions, type ToolCtx } from "@/lib/command/tools";
import { errorMessage } from "@/lib/errors";

export const maxDuration = 100;

const Body = z.object({ command: z.string().min(1).max(2000), businessId: z.string().uuid().nullable().optional() });
const MAX_TURNS = 6;
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5"]);

/**
 * Natural-language command centre: a manual tool-use loop where every tool is a real
 * application function. Approval-gated actions are deliberately not exposed as tools.
 */
export async function POST(req: NextRequest) {
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid command" }, { status: 400 });
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: "The command centre needs ANTHROPIC_API_KEY on the server." }, { status: 503 });

  const settings = await getSettings();
  const model = settings.models[settings.task_tiers.command ?? "standard"];
  const ctx: ToolCtx = { selectedBusinessId: parsed.data.businessId ?? null, links: [] };
  try {
    await assertBudget(ctx.selectedBusinessId, settings.monthly_ai_budget_usd);
  } catch (e) {
    return NextResponse.json({ error: errorMessage(e) }, { status: 402 });
  }

  const selectedName = ctx.selectedBusinessId ? (await db().from("businesses").select("name").eq("id", ctx.selectedBusinessId).maybeSingle()).data?.name : null;
  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{
    role: "user",
    content: `Currently selected business: ${selectedName ?? "none (all businesses)"}\nToday: ${new Date().toISOString().slice(0, 10)}\n\n<owner_command>\n${parsed.data.command}\n</owner_command>`,
  }];
  const tools = toolDefinitions();
  let cost = 0, inTok = 0, outTok = 0, cached = 0;
  const calls: { tool: string; ok: boolean }[] = [];
  const run = await db().from("agent_runs").insert({ agent: "command", model, status: "running", business_id: ctx.selectedBusinessId, request_summary: parsed.data.command.slice(0, 500) }).select("id").single();
  const finish = async (status: "completed" | "failed" | "refused", error?: string) => {
    if (run.data) await db().from("agent_runs").update({ status, input_tokens: inTok, output_tokens: outTok, cache_read_tokens: cached, cost_usd: cost, error: error ?? null, output: { calls } }).eq("id", run.data.id);
  };

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const res = await anthropic().beta.messages.create({
        model,
        max_tokens: 4000,
        ...(FALLBACK_MODELS.has(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        output_config: { effort: "low" },
        system: [{ type: "text", text: COMMAND_SYSTEM, cache_control: { type: "ephemeral" } }],
        tools,
        messages,
      });
      inTok += res.usage.input_tokens; outTok += res.usage.output_tokens; cached += res.usage.cache_read_input_tokens ?? 0;
      cost += estimateCostUsd(res.model ?? model, res.usage);

      if (res.stop_reason === "refusal") {
        await finish("refused");
        return NextResponse.json({ reply: "Claude declined this request.", actions: ctx.links });
      }
      if (res.stop_reason === "max_tokens") {
        await finish("failed", "max_tokens");
        return NextResponse.json({ error: "The command produced too long a response. Try a narrower request." }, { status: 500 });
      }
      const toolUses = res.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || !toolUses.length) {
        const text = res.content.filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
        await finish("completed");
        return NextResponse.json({ reply: text || "Done.", actions: dedupe(ctx.links) });
      }
      messages.push({ role: "assistant", content: res.content });
      const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const t = TOOLS.find((x) => x.name === tu.name);
        if (!t) { results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Unknown tool ${tu.name}` }); continue; }
        const input = t.schema.safeParse(tu.input ?? {});
        if (!input.success) { results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Invalid input: ${input.error.message}` }); calls.push({ tool: tu.name, ok: false }); continue; }
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const out = await (t.run as (i: any, c: ToolCtx) => Promise<unknown>)(input.data, ctx);
          results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out).slice(0, 20000) });
          calls.push({ tool: tu.name, ok: true });
        } catch (e) {
          results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: errorMessage(e) });
          calls.push({ tool: tu.name, ok: false });
        }
      }
      messages.push({ role: "user", content: results });
    }
    await finish("completed", "turn limit");
    return NextResponse.json({ reply: "I stopped after several steps without finishing. Try a more specific instruction.", actions: dedupe(ctx.links) });
  } catch (e) {
    await finish("failed", errorMessage(e));
    return NextResponse.json({ error: errorMessage(e) }, { status: 500 });
  }
}

function dedupe(links: ToolCtx["links"]) {
  const seen = new Set<string>();
  return links.filter((l) => (seen.has(l.href ?? l.label) ? false : (seen.add(l.href ?? l.label), true)));
}
