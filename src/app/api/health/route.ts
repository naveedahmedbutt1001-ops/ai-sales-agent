import { NextResponse } from "next/server";
import { envStatus } from "@/lib/env";

export async function GET() {
  const e = envStatus();
  return NextResponse.json({ ok: true, configured: e.ok, missing_count: e.missing.length, time: new Date().toISOString() });
}
