import { createHash } from "node:crypto";
import { TtlCache } from "../cache";
import {
  SocialAnalyticsError,
  type SocialAccountPostsResult,
  type SocialAnalyticsProvider,
  type SocialPostItem,
  type SocialPostsQuery
} from "../types";
import {
  ACCOUNT_FETCH_CONCURRENCY,
  fetchWithTransientRetry,
  isRecord,
  mapWithConcurrency,
  META_NUMERIC_ID_PATTERN,
  readBoundedJson,
  toNonNegativeInteger
} from "./meta-graph";
import {
  getPostizDatabaseCacheNamespace,
  isPostizDatabaseConfigured,
  loadLinkedInPageAccountsFromPostizDb,
  type PostizThreadsAccount
} from "./postiz-threads-db";

const LINKEDIN_API_ORIGIN = "https://api.linkedin.com";
const DEFAULT_LINKEDIN_API_VERSION = "202611";
const LINKEDIN_API_VERSION_PATTERN = /^\d{6}$/;
const LINKEDIN_CURSOR_PATTERN = /^\d{1,9}$/;
const LINKEDIN_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_UPSTREAM_POSTS_PAGES = 10;
const OLDER_POST_STOP_TOLERANCE = 3;
const LINKEDIN_STATS_BATCH_SIZE = 20;

interface LinkedInConfig {
  version: string;
  cacheNamespace: string;
}

interface RawLinkedInPagingLink {
  rel?: unknown;
  href?: unknown;
}

interface RawLinkedInPostNode {
  id?: unknown;
  publishedAt?: unknown;
  createdAt?: unknown;
  lifecycleState?: unknown;
  distribution?: {
    feedDistribution?: unknown;
  };
}

interface RawLinkedInPostsResponse {
  elements?: unknown;
  paging?: {
    start?: unknown;
    count?: unknown;
    links?: unknown;
    total?: unknown;
  };
}

interface RawLinkedInShareStatsElement {
  share?: unknown;
  ugcPost?: unknown;
  totalShareStatistics?: {
    impressionCount?: unknown;
    likeCount?: unknown;
    commentCount?: unknown;
    shareCount?: unknown;
  };
}

interface RawLinkedInShareStatsResponse {
  elements?: unknown;
}

const linkedinDirectoryCache = new TtlCache<PostizThreadsAccount[]>(LINKEDIN_DIRECTORY_CACHE_TTL_MS, 16);

function getLinkedInConfig(): LinkedInConfig | null {
  if (!isPostizDatabaseConfigured()) return null;
  const configuredVersion = (process.env.LINKEDIN_API_VERSION || "").trim();
  const version = configuredVersion || DEFAULT_LINKEDIN_API_VERSION;
  if (!LINKEDIN_API_VERSION_PATTERN.test(version)) {
    throw new SocialAnalyticsError(
      "LINKEDIN_API_VERSION is invalid. Expected YYYYMM format like 202611.",
      503,
      "LINKEDIN_CONFIG_INVALID"
    );
  }
  const dbNamespace = getPostizDatabaseCacheNamespace();
  const cacheNamespace = createHash("sha256")
    .update(`${version}\n${dbNamespace}`)
    .digest("hex")
    .slice(0, 16);
  return { version, cacheNamespace };
}

function summarizeLinkedInError(status: number): SocialAnalyticsError {
  if (status === 401) {
    return new SocialAnalyticsError("LinkedIn access token is invalid or expired.", 502, "LINKEDIN_TOKEN_INVALID");
  }
  if (status === 403) {
    return new SocialAnalyticsError(
      "LinkedIn access token lacks required permissions for this LinkedIn Page.",
      502,
      "LINKEDIN_PERMISSION_DENIED"
    );
  }
  if (status === 429) {
    return new SocialAnalyticsError("LinkedIn API rate limit reached. Retry later.", 429, "LINKEDIN_RATE_LIMITED");
  }
  return new SocialAnalyticsError(
    `LinkedIn API request failed (HTTP ${status}).`,
    502,
    "LINKEDIN_UPSTREAM_ERROR"
  );
}

async function fetchLinkedInJson<T>(url: URL, bearerToken: string, version: string): Promise<T> {
  if (url.origin !== LINKEDIN_API_ORIGIN) {
    throw new SocialAnalyticsError("Refused unexpected LinkedIn API URL.", 502, "LINKEDIN_INVALID_URL");
  }

  let response: Response;
  try {
    response = await fetchWithTransientRetry(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Linkedin-Version": version,
        "X-Restli-Protocol-Version": "2.0.0",
        Accept: "application/json"
      }
    });
  } catch {
    throw new SocialAnalyticsError("Could not reach LinkedIn API. Please try again.", 502, "LINKEDIN_NETWORK_ERROR");
  }

  let parsed: unknown;
  try {
    parsed = await readBoundedJson(response);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError("LinkedIn API returned invalid JSON.", 502, "LINKEDIN_INVALID_JSON");
  }

  if (!response.ok) {
    throw summarizeLinkedInError(response.status);
  }

  return parsed as T;
}

async function getLinkedInAccountsWithMeta(config: LinkedInConfig, bypassCache: boolean) {
  return linkedinDirectoryCache.getOrLoad(
    `li:pages:${config.cacheNamespace}`,
    () => loadLinkedInPageAccountsFromPostizDb(),
    { bypassCache }
  );
}

async function getLinkedInAccounts(config: LinkedInConfig, bypassCache: boolean): Promise<PostizThreadsAccount[]> {
  const result = await getLinkedInAccountsWithMeta(config, bypassCache);
  return result.value;
}

function parseNextStartOffset(
  paging: RawLinkedInPostsResponse["paging"],
  currentStart: number,
  returnedCount: number
): number | null {
  if (!isRecord(paging) || !Array.isArray(paging.links)) return null;
  for (const rawLink of paging.links) {
    if (!isRecord(rawLink)) continue;
    const link = rawLink as RawLinkedInPagingLink;
    if (link.rel !== "next" || typeof link.href !== "string" || !link.href.trim()) continue;
    try {
      const parsed = new URL(link.href, LINKEDIN_API_ORIGIN);
      const rawStart = parsed.searchParams.get("start");
      if (rawStart !== null && LINKEDIN_CURSOR_PATTERN.test(rawStart)) {
        const nextStart = Number(rawStart);
        if (Number.isSafeInteger(nextStart) && nextStart > currentStart) {
          return nextStart;
        }
      }
    } catch {
      // Fall through to returnedCount fallback below.
    }
    if (returnedCount > 0) {
      return currentStart + returnedCount;
    }
  }
  return null;
}

function normalizeLinkedInPostTimestampMs(node: RawLinkedInPostNode): number | null {
  if (typeof node.publishedAt === "number" && Number.isFinite(node.publishedAt) && node.publishedAt > 0) {
    return node.publishedAt;
  }
  if (typeof node.createdAt === "number" && Number.isFinite(node.createdAt) && node.createdAt > 0) {
    return node.createdAt;
  }
  return null;
}

function buildLinkedInPostUrl(postUrn: string): string {
  return `https://www.linkedin.com/feed/update/${postUrn}`;
}

async function fetchStatsBatch(
  config: LinkedInConfig,
  accessToken: string,
  orgUrn: string,
  paramName: "shares" | "ugcPosts",
  posts: SocialPostItem[]
): Promise<void> {
  if (posts.length === 0) return;

  const postById = new Map<string, SocialPostItem>();
  for (const post of posts) {
    postById.set(post.postId, post);
  }

  for (let offset = 0; offset < posts.length; offset += LINKEDIN_STATS_BATCH_SIZE) {
    const chunk = posts.slice(offset, offset + LINKEDIN_STATS_BATCH_SIZE);
    // Rest.li requires literal `List(...)` delimiters with percent-encoded URNs inside,
    // and explicit `count` because LinkedIn defaults to returning only 10 elements.
    const encodedList = chunk.map((post) => encodeURIComponent(post.postId)).join(",");
    const statsUrl = new URL(
      `${LINKEDIN_API_ORIGIN}/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(orgUrn)}&${paramName}=List(${encodedList})&count=${chunk.length}`
    );

    let payload: RawLinkedInShareStatsResponse;
    try {
      payload = await fetchLinkedInJson<RawLinkedInShareStatsResponse>(statsUrl, accessToken, config.version);
    } catch {
      // Stats batch failures degrade per-post metrics to null rather than failing the page.
      continue;
    }

    if (!Array.isArray(payload.elements)) continue;
    for (const raw of payload.elements) {
      if (!isRecord(raw)) continue;
      const element = raw as RawLinkedInShareStatsElement;
      const urn = typeof element.share === "string"
        ? element.share.trim()
        : typeof element.ugcPost === "string"
          ? element.ugcPost.trim()
          : "";
      if (!urn) continue;
      const target = postById.get(urn);
      if (!target || !isRecord(element.totalShareStatistics)) continue;
      const stats = element.totalShareStatistics;
      target.metrics.views = toNonNegativeInteger(stats.impressionCount);
      target.metrics.likes = toNonNegativeInteger(stats.likeCount);
      target.metrics.comments = toNonNegativeInteger(stats.commentCount);
      target.metrics.shares = toNonNegativeInteger(stats.shareCount);
    }
  }
}

async function fetchSingleLinkedInPagePosts(
  config: LinkedInConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  let currentStart = 0;
  if (query.cursor) {
    if (!LINKEDIN_CURSOR_PATTERN.test(query.cursor)) {
      throw new SocialAnalyticsError("Invalid cursor parameter for LinkedIn.", 400, "INVALID_CURSOR");
    }
    currentStart = Number(query.cursor);
  }

  const orgUrn = `urn:li:organization:${account.id}`;
  const sinceMs = query.since.getTime();
  const untilMs = query.until.getTime();

  const matchedPosts: SocialPostItem[] = [];
  const seenPostIds = new Set<string>();
  let nextStartOffset: number | null = null;
  let consecutiveOlderThanSince = 0;
  let reachedBeforeSince = false;

  for (let pageIndex = 0; pageIndex < MAX_UPSTREAM_POSTS_PAGES; pageIndex++) {
    const remainingNeeded = query.limit - matchedPosts.length;
    if (remainingNeeded <= 0) break;

    const postsUrl = new URL(`${LINKEDIN_API_ORIGIN}/rest/posts`);
    postsUrl.searchParams.set("author", orgUrn);
    postsUrl.searchParams.set("q", "author");
    // Request at most `remainingNeeded` so every upstream page is consumed cleanly
    // and LinkedIn's next `start` offset can be returned directly without skipping posts.
    postsUrl.searchParams.set("count", String(remainingNeeded));
    if (currentStart > 0) {
      postsUrl.searchParams.set("start", String(currentStart));
    }

    const payload = await fetchLinkedInJson<RawLinkedInPostsResponse>(
      postsUrl,
      account.accessToken,
      config.version
    );

    const rawElements = Array.isArray(payload.elements)
      ? payload.elements.filter((item): item is RawLinkedInPostNode => isRecord(item))
      : [];

    for (const node of rawElements) {
      const id = typeof node.id === "string" ? node.id.trim() : "";
      if (!id || seenPostIds.has(id)) continue;
      seenPostIds.add(id);

      // Keep only publicly published organization posts (exclude drafts, deleted posts, and dark ads).
      if (typeof node.lifecycleState === "string" && node.lifecycleState.toUpperCase() !== "PUBLISHED") {
        continue;
      }
      if (
        isRecord(node.distribution) &&
        typeof node.distribution.feedDistribution === "string" &&
        node.distribution.feedDistribution.toUpperCase() === "NONE"
      ) {
        continue;
      }

      const publishedMs = normalizeLinkedInPostTimestampMs(node);
      if (publishedMs === null) continue;

      if (publishedMs > untilMs) {
        consecutiveOlderThanSince = 0;
        continue;
      }

      if (publishedMs < sinceMs) {
        consecutiveOlderThanSince += 1;
        if (consecutiveOlderThanSince >= OLDER_POST_STOP_TOLERANCE) {
          reachedBeforeSince = true;
          break;
        }
        continue;
      }

      consecutiveOlderThanSince = 0;
      matchedPosts.push({
        postId: id,
        url: buildLinkedInPostUrl(id),
        publishedAt: new Date(publishedMs).toISOString(),
        metrics: {
          views: null,
          likes: null,
          comments: null,
          shares: null
        }
      });
    }

    const pageNextStart = parseNextStartOffset(payload.paging, currentStart, rawElements.length);
    nextStartOffset = pageNextStart;

    if (reachedBeforeSince || matchedPosts.length >= query.limit || pageNextStart === null || rawElements.length === 0) {
      break;
    }

    currentStart = pageNextStart;
  }

  matchedPosts.sort((a, b) => {
    const timeA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const timeB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return timeB - timeA;
  });

  if (matchedPosts.length > 0 && account.canReadInsights) {
    const sharePosts = matchedPosts.filter((post) => post.postId.startsWith("urn:li:share:"));
    const ugcPosts = matchedPosts.filter((post) => post.postId.startsWith("urn:li:ugcPost:"));
    await Promise.all([
      fetchStatsBatch(config, account.accessToken, orgUrn, "shares", sharePosts),
      fetchStatsBatch(config, account.accessToken, orgUrn, "ugcPosts", ugcPosts)
    ]);
  }

  const nextCursor = !reachedBeforeSince && nextStartOffset !== null ? String(nextStartOffset) : null;

  return {
    accountId: account.id,
    accountName: account.name,
    platform: "linkedin",
    posts: matchedPosts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

async function fetchSingleLinkedInPagePostsWithTokenReload(
  config: LinkedInConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  try {
    return await fetchSingleLinkedInPagePosts(config, account, query);
  } catch (error) {
    // If Postiz rotated a cached LinkedIn token in Postgres, reload once and retry seamlessly.
    if (
      !query.refresh &&
      error instanceof SocialAnalyticsError &&
      error.code === "LINKEDIN_TOKEN_INVALID"
    ) {
      const refreshedAccounts = await getLinkedInAccounts(config, true);
      const refreshed = refreshedAccounts.find((item) => item.id === account.id);
      if (refreshed && refreshed.accessToken !== account.accessToken) {
        return fetchSingleLinkedInPagePosts(config, refreshed, query);
      }
    }
    throw error;
  }
}

export const linkedinAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "linkedin",

  isConfigured(): boolean {
    return isPostizDatabaseConfigured();
  },

  validateAccountId(accountId: string): boolean {
    return META_NUMERIC_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getLinkedInConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "LinkedIn analytics is not configured. Set POSTIZ_DATABASE_URL on the server.",
        503,
        "LINKEDIN_NOT_CONFIGURED"
      );
    }
    const loaded = await getLinkedInAccountsWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((account) => ({
        accountId: account.id,
        accountName: account.name,
        platform: "linkedin" as const,
        canReadInsights: account.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getLinkedInConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "LinkedIn analytics is not configured. Set POSTIZ_DATABASE_URL on the server.",
        503,
        "LINKEDIN_NOT_CONFIGURED"
      );
    }

    let accounts = await getLinkedInAccounts(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetAccount = accounts.find((account) => account.id === query.accountId);
      if (!targetAccount && !query.refresh) {
        accounts = await getLinkedInAccounts(config, true);
        targetAccount = accounts.find((account) => account.id === query.accountId);
      }
      if (!targetAccount) {
        throw new SocialAnalyticsError(
          "The requested LinkedIn Page was not found under the configured Postiz database.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSingleLinkedInPagePostsWithTokenReload(config, targetAccount, query)];
    }

    if (accounts.length === 0) return [];

    return mapWithConcurrency(accounts, ACCOUNT_FETCH_CONCURRENCY, async (account) => {
      try {
        return await fetchSingleLinkedInPagePostsWithTokenReload(config, account, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this LinkedIn Page.";
        return {
          accountId: account.id,
          accountName: account.name,
          platform: "linkedin" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    linkedinDirectoryCache.clear();
  }
};
