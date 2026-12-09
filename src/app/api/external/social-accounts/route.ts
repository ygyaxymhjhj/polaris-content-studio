import {
  fetchSocialAccounts,
  isSupportedSocialAnalyticsPlatform,
  SocialAnalyticsError,
  SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS
} from "@/lib/social-analytics";
import { jsonNoStore, parseBooleanQueryFlag, verifyExternalAnalyticsToken } from "@/lib/social-analytics/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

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

  const refresh = parseBooleanQueryFlag(url.searchParams.get("refresh"));
  if (refresh === null) {
    return jsonNoStore({ error: "refresh must be true or false." }, 400);
  }

  try {
    const result = await fetchSocialAccounts({
      platform: platformParam,
      refresh
    });
    return jsonNoStore(result, 200);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) {
      return jsonNoStore({ error: error.message, code: error.code }, error.status);
    }
    return jsonNoStore({ error: "Failed to load social accounts." }, 502);
  }
}
