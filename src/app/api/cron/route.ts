import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { safeEqual } from "@/lib/crypto";
import { cronTick } from "@/lib/jobs/tick";

// Each invocation does a bounded batch of work and exits (Hostinger stops requests after 120 s).
export const maxDuration = 100;

function authorised(req: NextRequest) {
  const secret = env().CRON_SECRET;
  const given = req.headers.get("x-cron-key") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  return given.length > 0 && safeEqual(given, secret);
}

async function handle(req: NextRequest) {
  if (!authorised(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const e = env();
  try {
    const result = await cronTick({ timeBudgetMs: e.JOB_TIME_BUDGET_MS ?? 55_000, batchSize: e.JOB_BATCH_SIZE ?? 4 });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error("cron tick failed", err);
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
