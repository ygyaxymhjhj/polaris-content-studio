import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

export function jsonNoStore(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function verifyExternalAnalyticsToken(request: Request): NextResponse | null {
  const expectedToken = (process.env.SOCIAL_ANALYTICS_API_TOKEN || "").trim();
  if (!expectedToken || expectedToken.length < 32 || /[^\x21-\x7e]/.test(expectedToken)) {
    return jsonNoStore({ error: "Social analytics API is not configured." }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  const suppliedToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const expectedBytes = Buffer.from(expectedToken, "utf8");
  const suppliedBytes = Buffer.from(suppliedToken, "utf8");
  if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
    return jsonNoStore({ error: "Unauthorized." }, 401);
  }
  return null;
}

export function parseBooleanQueryFlag(raw: string | null): boolean | null {
  if (raw === null || raw === "") return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return null;
}
