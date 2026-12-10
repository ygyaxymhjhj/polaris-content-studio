import { TtlCache } from "../cache";
import {
  SocialAnalyticsError,
  type SocialAccountPostsResult,
  type SocialAnalyticsProvider,
  type SocialPostItem,
  type SocialPostMetrics,
  type SocialPostsQuery
} from "../types";
import {
  ACCOUNT_DIRECTORY_CACHE_TTL_MS,
  ACCOUNT_FETCH_CONCURRENCY,
  extractInsightMetricsMap,
  fetchGraphBatch,
  fetchGraphJson,
  getMetaConfig,
  hasAnalyzeTask,
  isMetaConfigured,
  isRecord,
  mapWithConcurrency,
  MAX_ACCOUNTS_PAGES,
  META_GRAPH_ORIGIN,
  META_NUMERIC_ID_PATTERN,
  normalizeHttpUrl,
  normalizeIsoTimestamp,
  resolveSafeNextGraphUrl,
  toNonNegativeInteger,
  type MetaConfig,
  type RawGraphError
} from "./meta-graph";

const MAX_UPSTREAM_MEDIA_PAGES = 10;
// Instagram allows up to 3 pinned posts at the top of /{ig-user-id}/media regardless of timestamp.
// Requiring 4 consecutive posts older than `since` avoids stopping early on pinned historical posts.
const PINNED_POST_TOLERANCE = 4;

interface InstagramManagedAccount {
  id: string;
  name: string;
  canReadInsights: boolean;
}

interface RawInstagramBusinessAccountNode {
  id?: unknown;
  username?: unknown;
  name?: unknown;
}

interface RawPageWithInstagramNode {
  id?: unknown;
  tasks?: unknown;
  instagram_business_account?: unknown;
}

interface RawAccountsResponse {
  data?: unknown;
  paging?: { next?: unknown };
  error?: RawGraphError;
}

interface RawInstagramMediaNode {
  id?: unknown;
  permalink?: unknown;
  timestamp?: unknown;
  like_count?: unknown;
  comments_count?: unknown;
}

interface RawInstagramMediaResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    next?: unknown;
  };
  error?: RawGraphError;
}

const igAccountDirectoryCache = new TtlCache<InstagramManagedAccount[]>(ACCOUNT_DIRECTORY_CACHE_TTL_MS, 16);

async function loadInstagramAccounts(config: MetaConfig): Promise<InstagramManagedAccount[]> {
  const accountsById = new Map<string, InstagramManagedAccount>();
  let nextUrl: URL | null = new URL(`${META_GRAPH_ORIGIN}/${config.version}/me/accounts`);
  nextUrl.searchParams.set("fields", "id,name,tasks,instagram_business_account{id,username,name}");
  nextUrl.searchParams.set("limit", "100");

  for (let pageIndex = 0; pageIndex < MAX_ACCOUNTS_PAGES && nextUrl; pageIndex++) {
    const payload = await fetchGraphJson<RawAccountsResponse>(
      nextUrl,
      config.systemUserToken,
      "this Instagram account"
    );
    if (Array.isArray(payload.data)) {
      for (const raw of payload.data) {
        if (!isRecord(raw)) continue;
        const pageNode = raw as RawPageWithInstagramNode;
        if (!isRecord(pageNode.instagram_business_account)) continue;

        const igNode = pageNode.instagram_business_account as RawInstagramBusinessAccountNode;
        const id = typeof igNode.id === "string" ? igNode.id.trim() : "";
        if (!id || !META_NUMERIC_ID_PATTERN.test(id)) continue;

        const username = typeof igNode.username === "string" && igNode.username.trim()
          ? igNode.username.trim()
          : null;
        const displayName = typeof igNode.name === "string" && igNode.name.trim()
          ? igNode.name.trim()
          : null;
        const accountName = username ?? displayName ?? id;
        const canReadInsights = hasAnalyzeTask(pageNode.tasks);

        const existing = accountsById.get(id);
        if (!existing) {
          accountsById.set(id, { id, name: accountName, canReadInsights });
        } else {
          if (!existing.canReadInsights && canReadInsights) {
            existing.canReadInsights = true;
          }
          if (existing.name === id && accountName !== id) {
            existing.name = accountName;
          }
        }
      }
    }

    nextUrl = resolveSafeNextGraphUrl(payload.paging?.next);
  }

  return Array.from(accountsById.values());
}

async function getInstagramAccountsWithMeta(config: MetaConfig, bypassCache: boolean) {
  return igAccountDirectoryCache.getOrLoad(
    `ig:accounts:${config.cacheNamespace}`,
    () => loadInstagramAccounts(config),
    { bypassCache }
  );
}

async function getInstagramAccounts(config: MetaConfig, bypassCache: boolean): Promise<InstagramManagedAccount[]> {
  const result = await getInstagramAccountsWithMeta(config, bypassCache);
  return result.value;
}

async function enrichInstagramPostInsights(
  config: MetaConfig,
  posts: SocialPostItem[]
): Promise<void> {
  if (posts.length === 0) return;

  const requestedMetricsPerPost: Array<Array<keyof SocialPostMetrics>> = posts.map((post) => {
    const metrics: Array<keyof SocialPostMetrics> = ["views", "shares"];
    if (post.metrics.likes === null) metrics.push("likes");
    if (post.metrics.comments === null) metrics.push("comments");
    return metrics;
  });

  const primaryUrls = posts.map(
    (post, index) => `${encodeURIComponent(post.postId)}/insights?metric=${requestedMetricsPerPost[index].join(",")}`
  );
  const primaryResponses = await fetchGraphBatch(config.version, config.systemUserToken, primaryUrls);

  const fallbackRequests: Array<{
    postIndex: number;
    field: keyof SocialPostMetrics;
    relativeUrl: string;
  }> = [];

  for (let i = 0; i < posts.length; i++) {
    const item = primaryResponses[i] ?? null;
    const metricsMap = extractInsightMetricsMap(item);
    if (metricsMap) {
      const views = metricsMap.get("views");
      if (views !== undefined) posts[i].metrics.views = views;
      const shares = metricsMap.get("shares");
      if (shares !== undefined) posts[i].metrics.shares = shares;
      if (posts[i].metrics.likes === null) {
        const likes = metricsMap.get("likes");
        if (likes !== undefined) posts[i].metrics.likes = likes;
      }
      if (posts[i].metrics.comments === null) {
        const comments = metricsMap.get("comments");
        if (comments !== undefined) posts[i].metrics.comments = comments;
      }
    } else if (item && item.code === 400 && requestedMetricsPerPost[i].length > 1) {
      // If one metric is unsupported on a specific legacy/special post, retry each metric individually
      // so the remaining supported metrics are still populated.
      for (const field of requestedMetricsPerPost[i]) {
        fallbackRequests.push({
          postIndex: i,
          field,
          relativeUrl: `${encodeURIComponent(posts[i].postId)}/insights?metric=${field}`
        });
      }
    }
  }

  if (fallbackRequests.length > 0) {
    const fallbackResponses = await fetchGraphBatch(
      config.version,
      config.systemUserToken,
      fallbackRequests.map((req) => req.relativeUrl)
    );
    for (let i = 0; i < fallbackRequests.length; i++) {
      const metricsMap = extractInsightMetricsMap(fallbackResponses[i] ?? null);
      if (!metricsMap) continue;
      const { postIndex, field } = fallbackRequests[i];
      const value = metricsMap.get(field);
      if (value !== undefined && posts[postIndex].metrics[field] === null) {
        posts[postIndex].metrics[field] = value;
      }
    }
  }
}

async function fetchSingleInstagramAccountPosts(
  config: MetaConfig,
  account: InstagramManagedAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  const sinceMs = query.since.getTime();
  const untilMs = query.until.getTime();

  const matchedPosts: SocialPostItem[] = [];
  const seenPostIds = new Set<string>();
  let currentAfter: string | null = query.cursor ?? null;
  let lastAfter: string | null = null;
  let consecutiveOlderThanSince = 0;
  let reachedBeforeSince = false;

  for (let pageIndex = 0; pageIndex < MAX_UPSTREAM_MEDIA_PAGES; pageIndex++) {
    const remainingNeeded = query.limit - matchedPosts.length;
    if (remainingNeeded <= 0) break;

    const mediaUrl = new URL(`${META_GRAPH_ORIGIN}/${config.version}/${encodeURIComponent(account.id)}/media`);
    mediaUrl.searchParams.set("fields", "id,permalink,timestamp,like_count,comments_count");
    // Request at most `remainingNeeded` so an upstream page is always consumed cleanly and Meta's
    // native `paging.cursors.after` can be returned directly without skipping or duplicating posts.
    mediaUrl.searchParams.set("limit", String(remainingNeeded));
    if (currentAfter) {
      mediaUrl.searchParams.set("after", currentAfter);
    }

    const payload = await fetchGraphJson<RawInstagramMediaResponse>(
      mediaUrl,
      config.systemUserToken,
      "this Instagram account"
    );

    const rawItems = Array.isArray(payload.data)
      ? payload.data.filter(
          (item): item is RawInstagramMediaNode => isRecord(item) && typeof item.id === "string" && Boolean(item.id.trim())
        )
      : [];

    for (const node of rawItems) {
      const id = String(node.id).trim();
      if (seenPostIds.has(id)) continue;
      seenPostIds.add(id);

      const publishedAt = normalizeIsoTimestamp(node.timestamp);
      if (!publishedAt) continue;

      const publishedMs = Date.parse(publishedAt);
      if (publishedMs > untilMs) {
        consecutiveOlderThanSince = 0;
        continue;
      }

      if (publishedMs < sinceMs) {
        consecutiveOlderThanSince += 1;
        if (consecutiveOlderThanSince >= PINNED_POST_TOLERANCE) {
          reachedBeforeSince = true;
          break;
        }
        continue;
      }

      consecutiveOlderThanSince = 0;
      matchedPosts.push({
        postId: id,
        url: normalizeHttpUrl(node.permalink),
        publishedAt,
        metrics: {
          views: null,
          likes: toNonNegativeInteger(node.like_count),
          comments: toNonNegativeInteger(node.comments_count),
          shares: null
        }
      });
    }

    const hasUpstreamNext = typeof payload.paging?.next === "string" && Boolean(payload.paging.next.trim());
    const pageNextAfter = hasUpstreamNext && typeof payload.paging?.cursors?.after === "string" && payload.paging.cursors.after.trim()
      ? payload.paging.cursors.after.trim()
      : null;

    lastAfter = pageNextAfter;

    if (reachedBeforeSince || matchedPosts.length >= query.limit || !pageNextAfter || rawItems.length === 0) {
      break;
    }

    currentAfter = pageNextAfter;
  }

  // Sort matched posts newest-first in case a pinned post within [since, until] appeared at the top.
  matchedPosts.sort((a, b) => {
    const timeA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const timeB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return timeB - timeA;
  });

  if (matchedPosts.length > 0 && account.canReadInsights) {
    await enrichInstagramPostInsights(config, matchedPosts);
  }

  const nextCursor = !reachedBeforeSince && lastAfter ? lastAfter : null;

  return {
    accountId: account.id,
    accountName: account.name,
    platform: "instagram",
    posts: matchedPosts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

export const instagramAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "instagram",

  isConfigured(): boolean {
    return isMetaConfigured();
  },

  validateAccountId(accountId: string): boolean {
    return META_NUMERIC_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getMetaConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Instagram analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }
    const loaded = await getInstagramAccountsWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((account) => ({
        accountId: account.id,
        accountName: account.name,
        platform: "instagram" as const,
        canReadInsights: account.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getMetaConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Instagram analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }

    let accounts = await getInstagramAccounts(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetAccount = accounts.find((account) => account.id === query.accountId);
      if (!targetAccount && !query.refresh) {
        // Reload once in case an Instagram Business account was recently linked to a Facebook Page.
        accounts = await getInstagramAccounts(config, true);
        targetAccount = accounts.find((account) => account.id === query.accountId);
      }
      if (!targetAccount) {
        throw new SocialAnalyticsError(
          "The requested Instagram account was not found under the configured Meta Business Manager token.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSingleInstagramAccountPosts(config, targetAccount, query)];
    }

    if (accounts.length === 0) return [];

    return mapWithConcurrency(accounts, ACCOUNT_FETCH_CONCURRENCY, async (account) => {
      try {
        return await fetchSingleInstagramAccountPosts(config, account, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this Instagram account.";
        return {
          accountId: account.id,
          accountName: account.name,
          platform: "instagram" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    igAccountDirectoryCache.clear();
  }
};
