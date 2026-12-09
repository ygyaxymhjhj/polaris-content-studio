import {
  fetchSocialPosts,
  isSupportedSocialAnalyticsPlatform,
  SocialAnalyticsError,
  SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS
} from "@/lib/social-analytics";
import { jsonNoStore, parseBooleanQueryFlag, verifyExternalAnalyticsToken } from "@/lib/social-analytics/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 50;

const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_LOOKBACK_DAYS = 366;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const CURSOR_PATTERN = /^[\x21-\x7e]{1,512}$/;
const UNIX_SECONDS_PATTERN = /^\d{1,12}$/;
const DATE_ONLY_PATTERN = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

function isValidCalendarDate(datePart: string): boolean {
  const calendarDate = new Date(`${datePart}T00:00:00.000Z`);
  return !Number.isNaN(calendarDate.getTime()) && calendarDate.toISOString().slice(0, 10) === datePart;
}

function parseTimestampParam(raw: string, boundary: "start" | "end"): Date | null {
  const value = raw.trim();
  if (!value) return null;

  if (UNIX_SECONDS_PATTERN.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds)) return null;
    const date = new Date(seconds * 1000);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const dateOnly = value.match(DATE_ONLY_PATTERN);
  if (dateOnly) {
    if (!isValidCalendarDate(dateOnly[1])) return null;
    return new Date(`${dateOnly[1]}${boundary === "start" ? "T00:00:00.000Z" : "T23:59:59.999Z"}`);
  }

  const isoMatch = value.match(ISO_DATETIME_PATTERN);
  if (isoMatch) {
    if (!isValidCalendarDate(isoMatch[1])) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed) : null;
  }

  return null;
}

export async function GET(request: Request) {
  const authError = verifyExternalAnalyticsToken(request);
  if (authError) return authError;

  const url = new URL(request.url);
  const platformParam = (url.searchParams.get("platform") || "facebook").trim().toLowerCase();
  if (!isSupportedSocialAnalyticsPlatform(platformParam)) {
    return jsonNoStore(
      {
        error: `Unsupported platform "${platformParam}". Supported platforms: ${SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS.join(", ")}.`
      },
      400
    );
  }

  const rawAccountId = url.searchParams.get("accountId");
  const accountId = rawAccountId !== null ? rawAccountId.trim() : "";
  if (rawAccountId !== null && !accountId) {
    return jsonNoStore({ error: "accountId cannot be empty when provided." }, 400);
  }

  const rawCursor = url.searchParams.get("cursor");
  const cursor = rawCursor !== null ? rawCursor.trim() : "";
  if (rawCursor !== null && !cursor) {
    return jsonNoStore({ error: "cursor cannot be empty when provided." }, 400);
  }
  if (cursor && !CURSOR_PATTERN.test(cursor)) {
    return jsonNoStore({ error: "Invalid cursor parameter." }, 400);
  }
  if (cursor && !accountId) {
    return jsonNoStore({ error: "cursor requires accountId to be specified." }, 400);
  }

  const rawLimit = url.searchParams.get("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    if (!/^\d+$/.test(rawLimit.trim())) {
      return jsonNoStore({ error: `limit must be an integer between 1 and ${MAX_LIMIT}.` }, 400);
    }
    const parsedLimit = Number(rawLimit.trim());
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIMIT) {
      return jsonNoStore({ error: `limit must be an integer between 1 and ${MAX_LIMIT}.` }, 400);
    }
    limit = parsedLimit;
  }

  const refresh = parseBooleanQueryFlag(url.searchParams.get("refresh"));
  if (refresh === null) {
    return jsonNoStore({ error: "refresh must be true or false." }, 400);
  }

  // Floor default `until` to the current minute so closely spaced default calls reuse the 5-min cache.
  const defaultUntilMs = Math.floor(Date.now() / 60_000) * 60_000;
  const rawUntil = url.searchParams.get("until");
  const until = rawUntil !== null && rawUntil.trim() !== ""
    ? parseTimestampParam(rawUntil, "end")
    : new Date(defaultUntilMs);
  if (!until) {
    return jsonNoStore({ error: "Invalid until timestamp. Use ISO 8601 (with timezone or YYYY-MM-DD) or Unix seconds." }, 400);
  }

  const rawSince = url.searchParams.get("since");
  const since = rawSince !== null && rawSince.trim() !== ""
    ? parseTimestampParam(rawSince, "start")
    : new Date(until.getTime() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  if (!since) {
    return jsonNoStore({ error: "Invalid since timestamp. Use ISO 8601 (with timezone or YYYY-MM-DD) or Unix seconds." }, 400);
  }

  if (since.getTime() > until.getTime()) {
    return jsonNoStore({ error: "since must be earlier than or equal to until." }, 400);
  }
  if (until.getTime() - since.getTime() > MAX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) {
    return jsonNoStore({ error: `Date range cannot exceed ${MAX_LOOKBACK_DAYS} days.` }, 400);
  }

  try {
    const result = await fetchSocialPosts({
      platform: platformParam,
      ...(accountId ? { accountId } : {}),
      since,
      until,
      limit,
      ...(cursor ? { cursor } : {}),
      refresh
    });
    return jsonNoStore(result, 200);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) {
      return jsonNoStore({ error: error.message, code: error.code }, error.status);
    }
    return jsonNoStore({ error: "Failed to load social post metrics." }, 502);
  }
}
