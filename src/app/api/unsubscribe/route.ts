import { NextResponse, type NextRequest } from "next/server";
import { verifySignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { db } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/activity";

async function unsubscribe(token: string | null) {
  if (!token) return false;
  const data = verifySignedToken<{ b: string; e: string }>(token, env().ENCRYPTION_KEY);
  if (!data?.e || !data.b) return false;
  const r = await db().from("suppression_list").insert({ business_id: data.b, email: data.e, reason: "unsubscribe", source: "unsubscribe_link" });
  if (r.error && r.error.code !== "23505") throw new Error(r.error.message);
  await logActivity({ businessId: data.b, actor: "system", action: "contact.unsubscribed", details: { email: data.e, via: "link" } });
  return true;
}

// Link click
export async function GET(req: NextRequest) {
  const ok = await unsubscribe(req.nextUrl.searchParams.get("t"));
  return NextResponse.redirect(new URL(`/unsubscribed?ok=${ok ? 1 : 0}`, env().APP_URL));
}

// RFC 8058 one-click (List-Unsubscribe-Post)
export async function POST(req: NextRequest) {
  const ok = await unsubscribe(req.nextUrl.searchParams.get("t"));
  return new NextResponse(null, { status: ok ? 200 : 400 });
}
