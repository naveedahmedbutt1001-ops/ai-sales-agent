import { NextResponse, type NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { ownerOrNull } from "@/lib/auth";
import { buildAuthUrl, googleConfigured, type GooglePurpose } from "@/lib/google/oauth";
import { createSignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";

export async function GET(req: NextRequest) {
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.redirect(new URL("/login", req.url));
  const purpose = req.nextUrl.searchParams.get("purpose") as GooglePurpose | null;
  if (purpose !== "gmail" && purpose !== "google_calendar") return NextResponse.json({ error: "invalid purpose" }, { status: 400 });
  if (!googleConfigured()) return NextResponse.redirect(new URL("/integrations?error=google_not_configured", req.url));
  const nonce = randomUUID();
  const state = createSignedToken({ purpose, nonce }, env().ENCRYPTION_KEY, 600);
  const res = NextResponse.redirect(buildAuthUrl(purpose, state, req.nextUrl.searchParams.get("hint") ?? undefined));
  res.cookies.set("g_oauth_nonce", nonce, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 600, path: "/api/oauth/google" });
  return res;
}
