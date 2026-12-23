import { NextResponse, type NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { ownerOrNull } from "@/lib/auth";
import { buildMicrosoftAuthUrl, microsoftConfigured } from "@/lib/microsoft/graph";
import { createSignedToken } from "@/lib/crypto";
import { env } from "@/lib/env";

export async function GET(req: NextRequest) {
  const owner = await ownerOrNull();
  if (!owner) return NextResponse.redirect(new URL("/login", req.url));
  if (!microsoftConfigured()) return NextResponse.redirect(new URL("/integrations?error=microsoft_not_configured", req.url));
  const nonce = randomUUID();
  const state = createSignedToken({ purpose: "outlook_calendar", nonce }, env().ENCRYPTION_KEY, 600);
  const res = NextResponse.redirect(buildMicrosoftAuthUrl(state));
  res.cookies.set("ms_oauth_nonce", nonce, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 600, path: "/api/oauth/microsoft" });
  return res;
}
