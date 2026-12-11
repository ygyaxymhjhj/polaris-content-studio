import { TtlCache } from "./cache";
import { facebookAnalyticsProvider } from "./providers/facebook";
import { instagramAnalyticsProvider } from "./providers/instagram";
import { linkedinAnalyticsProvider } from "./providers/linkedin";
import { threadsAnalyticsProvider } from "./providers/threads";
import { xAnalyticsProvider } from "./providers/x";
import { youtubeAnalyticsProvider } from "./providers/youtube";
import {
  SocialAnalyticsError,
  type SocialAccountPostsResult,
  type SocialAccountsQuery,
  type SocialAccountsResponse,
  type SocialAnalyticsPlatform,
  type SocialAnalyticsProvider,
  type SocialPostsQuery,
  type SocialPostsResponse
} from "./types";

const RESPONSE_CACHE_TTL_MS = 5 * 60 * 1000;
const RESPONSE_CACHE_MAX_ENTRIES = 200;

const providers = new Map<SocialAnalyticsPlatform, SocialAnalyticsProvider>([
  [facebookAnalyticsProvider.platform, facebookAnalyticsProvider],
  [instagramAnalyticsProvider.platform, instagramAnalyticsProvider],
  [threadsAnalyticsProvider.platform, threadsAnalyticsProvider],
  [linkedinAnalyticsProvider.platform, linkedinAnalyticsProvider],
  [xAnalyticsProvider.platform, xAnalyticsProvider],
  [youtubeAnalyticsProvider.platform, youtubeAnalyticsProvider]
]);

const responseCache = new TtlCache<SocialAccountPostsResult[]>(RESPONSE_CACHE_TTL_MS, RESPONSE_CACHE_MAX_ENTRIES);

export function getSocialAnalyticsProvider(platform: SocialAnalyticsPlatform): SocialAnalyticsProvider {
  const provider = providers.get(platform);
  if (!provider) {
    throw new SocialAnalyticsError(`Unsupported platform: ${platform}`, 400, "UNSUPPORTED_PLATFORM");
  }
  return provider;
}

function buildCacheKey(query: SocialPostsQuery): string {
  const sinceSec = Math.floor(query.since.getTime() / 1000);
  const untilSec = Math.floor(query.until.getTime() / 1000);
  return JSON.stringify([
    query.platform,
    query.accountId ?? "*",
    sinceSec,
    untilSec,
    query.limit,
    query.cursor ?? ""
  ]);
}

export async function fetchSocialAccounts(query: SocialAccountsQuery): Promise<SocialAccountsResponse> {
  const provider = getSocialAnalyticsProvider(query.platform);
  if (!provider.isConfigured()) {
    throw new SocialAnalyticsError(
      `Analytics provider for "${query.platform}" is not configured on the server.`,
      503,
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  const loaded = await provider.listAccounts({ refresh: Boolean(query.refresh) });
  return {
    platform: query.platform,
    fetchedAt: loaded.fetchedAt,
    cached: loaded.cached,
    accounts: loaded.accounts
  };
}

export async function fetchSocialPosts(query: SocialPostsQuery): Promise<SocialPostsResponse> {
  const provider = getSocialAnalyticsProvider(query.platform);
  if (!provider.isConfigured()) {
    throw new SocialAnalyticsError(
      `Analytics provider for "${query.platform}" is not configured on the server.`,
      503,
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  if (query.accountId && !provider.validateAccountId(query.accountId)) {
    throw new SocialAnalyticsError("Invalid accountId format for the selected platform.", 400, "INVALID_ACCOUNT_ID");
  }

  const cacheKey = buildCacheKey(query);
  const loaded = await responseCache.getOrLoad(
    cacheKey,
    () => provider.fetchAccountPosts(query),
    { bypassCache: Boolean(query.refresh) }
  );

  return {
    platform: query.platform,
    fetchedAt: loaded.fetchedAt,
    cached: loaded.cached,
    accounts: loaded.value
  };
}

export function clearSocialAnalyticsCaches(): void {
  responseCache.clear();
  for (const provider of providers.values()) {
    provider.clearCache?.();
  }
}

export {
  SocialAnalyticsError,
  SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS,
  isSupportedSocialAnalyticsPlatform,
  type SocialAccountPostsPagination,
  type SocialAccountPostsResult,
  type SocialAccountSummary,
  type SocialAccountsQuery,
  type SocialAccountsResponse,
  type SocialAnalyticsPlatform,
  type SocialAnalyticsProvider,
  type SocialPostItem,
  type SocialPostMetrics,
  type SocialPostsQuery,
  type SocialPostsResponse
} from "./types";
