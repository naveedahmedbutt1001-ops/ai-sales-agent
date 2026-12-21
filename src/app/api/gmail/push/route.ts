import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/supabase/admin";
import { enqueue } from "@/lib/jobs/queue";
import { safeEqual } from "@/lib/crypto";

/** Google Pub/Sub push endpoint for Gmail watch notifications. Optional; polling is the fallback. */
export async function POST(req: NextRequest) {
  const secret = process.env.GMAIL_PUSH_SECRET;
  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!secret || !token || !safeEqual(token, secret)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { message?: { data?: string } } | null;
  if (!body?.message?.data) return new NextResponse(null, { status: 204 });
  try {
    const data = JSON.parse(Buffer.from(body.message.data, "base64").toString("utf8")) as { emailAddress?: string; historyId?: string | number };
    if (!data.emailAddress) return new NextResponse(null, { status: 204 });
    const integ = await db().from("integrations").select("id").eq("provider", "gmail").eq("account_email", data.emailAddress.toLowerCase()).eq("status", "active").maybeSingle();
    if (integ.data) {
      await enqueue({ type: "inbox.sync", businessId: null, payload: { integration_id: integ.data.id }, idempotencyKey: `push:${integ.data.id}:${data.historyId}`, priority: 9, maxAttempts: 3 });
    }
  } catch {
    /* malformed notification: acknowledge so Pub/Sub does not retry forever */
  }
  return new NextResponse(null, { status: 204 });
}
