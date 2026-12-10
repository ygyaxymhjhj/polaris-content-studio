import { TtlCache } from "../cache";
import {
  SocialAnalyticsError,
  type SocialAccountPostsResult,
  type SocialAnalyticsProvider,
  type SocialPostItem,
  type SocialPostsQuery
} from "../types";
import {
  ACCOUNT_DIRECTORY_CACHE_TTL_MS,
  ACCOUNT_FETCH_CONCURRENCY,
  extractInsightMetric,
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

interface FacebookManagedPage {
  id: string;
  name: string;
  accessToken: string;
  canReadInsights: boolean;
}

interface RawAccountNode {
  id?: unknown;
  name?: unknown;
  tasks?: unknown;
  access_token?: unknown;
}

interface RawAccountsResponse {
  data?: unknown;
  paging?: { next?: unknown };
  error?: RawGraphError;
}

interface RawPostAttachment {
  media_type?: unknown;
  type?: unknown;
  target?: { id?: unknown };
}

interface RawPostNode {
  id?: unknown;
  permalink_url?: unknown;
  created_time?: unknown;
  shares?: { count?: unknown };
  comments?: { summary?: { total_count?: unknown } };
  reactions?: { summary?: { total_count?: unknown } };
  attachments?: { data?: unknown };
}

interface RawPostsResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    next?: unknown;
  };
  error?: RawGraphError;
}

const pageDirectoryCache = new TtlCache<FacebookManagedPage[]>(ACCOUNT_DIRECTORY_CACHE_TTL_MS, 16);

async function loadManagedPages(config: MetaConfig): Promise<FacebookManagedPage[]> {
  const pages: FacebookManagedPage[] = [];
  const seenIds = new Set<string>();
  let nextUrl: URL | null = new URL(`${META_GRAPH_ORIGIN}/${config.version}/me/accounts`);
  nextUrl.searchParams.set("fields", "id,name,tasks,access_token");
  nextUrl.searchParams.set("limit", "100");

  for (let pageIndex = 0; pageIndex < MAX_ACCOUNTS_PAGES && nextUrl; pageIndex++) {
    const payload = await fetchGraphJson<RawAccountsResponse>(
      nextUrl,
      config.systemUserToken,
      "this Facebook Page"
    );
    if (Array.isArray(payload.data)) {
      for (const raw of payload.data) {
        if (!isRecord(raw)) continue;
        const node = raw as RawAccountNode;
        const id = typeof node.id === "string" ? node.id.trim() : "";
        const accessToken = typeof node.access_token === "string" ? node.access_token.trim() : "";
        if (!id || !META_NUMERIC_ID_PATTERN.test(id) || !accessToken || seenIds.has(id)) continue;
        seenIds.add(id);
        pages.push({
          id,
          name: typeof node.name === "string" && node.name.trim() ? node.name.trim() : id,
          accessToken,
          canReadInsights: hasAnalyzeTask(node.tasks)
        });
      }
    }

    nextUrl = resolveSafeNextGraphUrl(payload.paging?.next);
  }

  return pages;
}

async function getManagedPagesWithMeta(config: MetaConfig, bypassCache: boolean) {
  return pageDirectoryCache.getOrLoad(
    `fb:pages:${config.cacheNamespace}`,
    () => loadManagedPages(config),
    { bypassCache }
  );
}

async function getManagedPages(config: MetaConfig, bypassCache: boolean): Promise<FacebookManagedPage[]> {
  const result = await getManagedPagesWithMeta(config, bypassCache);
  return result.value;
}

function extractVideoTargetId(node: RawPostNode): string | null {
  const attachments = isRecord(node.attachments) && Array.isArray(node.attachments.data)
    ? node.attachments.data
    : [];
  for (const raw of attachments) {
    if (!isRecord(raw)) continue;
    const attachment = raw as RawPostAttachment;
    const mediaType = typeof attachment.media_type === "string"
      ? attachment.media_type.toLowerCase()
      : typeof attachment.type === "string"
        ? attachment.type.toLowerCase()
        : "";
    const targetId = isRecord(attachment.target) && typeof attachment.target.id === "string"
      ? attachment.target.id.trim()
      : "";
    if (!targetId || !META_NUMERIC_ID_PATTERN.test(targetId)) continue;
    if (mediaType.includes("video") || mediaType.includes("reel")) {
      return targetId;
    }
  }
  return null;
}

async function fetchSinglePagePosts(
  config: MetaConfig,
  page: FacebookManagedPage,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  const postsUrl = new URL(`${META_GRAPH_ORIGIN}/${config.version}/${encodeURIComponent(page.id)}/posts`);
  postsUrl.searchParams.set(
    "fields",
    "id,permalink_url,created_time,shares,comments.limit(0).summary(true),reactions.limit(0).summary(true),attachments{media_type,type,target{id}}"
  );
  postsUrl.searchParams.set("since", String(Math.floor(query.since.getTime() / 1000)));
  postsUrl.searchParams.set("until", String(Math.floor(query.until.getTime() / 1000)));
  postsUrl.searchParams.set("limit", String(query.limit));
  if (query.cursor) {
    postsUrl.searchParams.set("after", query.cursor);
  }

  const payload = await fetchGraphJson<RawPostsResponse>(postsUrl, page.accessToken, "this Facebook Page");
  const rawPosts = Array.isArray(payload.data)
    ? payload.data.filter((item): item is RawPostNode => isRecord(item) && typeof item.id === "string" && Boolean(item.id.trim()))
    : [];

  const posts: SocialPostItem[] = rawPosts.map((node) => {
    const id = String(node.id).trim();
    const likes = toNonNegativeInteger(node.reactions?.summary?.total_count);
    const comments = toNonNegativeInteger(node.comments?.summary?.total_count);
    const shares = node.shares === undefined ? 0 : (toNonNegativeInteger(node.shares?.count) ?? 0);
    return {
      postId: id,
      url: normalizeHttpUrl(node.permalink_url),
      publishedAt: normalizeIsoTimestamp(node.created_time),
      metrics: {
        views: null,
        likes,
        comments,
        shares
      }
    };
  });

  if (posts.length > 0 && page.canReadInsights) {
    // Fetch post_media_view via Graph Batch API so one unmeasurable post cannot break the page.
    const postInsightsResponses = await fetchGraphBatch(
      config.version,
      page.accessToken,
      posts.map((post) => `${encodeURIComponent(post.postId)}/insights?metric=post_media_view&period=lifetime`)
    );

    const videoFallbackTargets: Array<{ index: number; videoId: string }> = [];
    for (let i = 0; i < posts.length; i++) {
      const views = extractInsightMetric(postInsightsResponses[i] ?? null, ["post_media_view"]);
      if (views !== null) {
        posts[i].metrics.views = views;
      } else {
        const videoId = extractVideoTargetId(rawPosts[i]);
        if (videoId) {
          videoFallbackTargets.push({ index: i, videoId });
        }
      }
    }

    if (videoFallbackTargets.length > 0) {
      const videoResponses = await fetchGraphBatch(
        config.version,
        page.accessToken,
        videoFallbackTargets.map(
          ({ videoId }) => `${encodeURIComponent(videoId)}/video_insights?metric=total_video_views,fb_reels_total_plays`
        )
      );
      for (let i = 0; i < videoFallbackTargets.length; i++) {
        const views = extractInsightMetric(videoResponses[i] ?? null, ["fb_reels_total_plays", "total_video_views"]);
        if (views !== null) {
          posts[videoFallbackTargets[i].index].metrics.views = views;
        }
      }
    }
  }

  const hasNextPage = typeof payload.paging?.next === "string" && Boolean(payload.paging.next.trim());
  const nextCursor = hasNextPage && typeof payload.paging?.cursors?.after === "string" && payload.paging.cursors.after.trim()
    ? payload.paging.cursors.after.trim()
    : null;

  return {
    accountId: page.id,
    accountName: page.name,
    platform: "facebook",
    posts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

export const facebookAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "facebook",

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
        "Facebook analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }
    const loaded = await getManagedPagesWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((page) => ({
        accountId: page.id,
        accountName: page.name,
        platform: "facebook" as const,
        canReadInsights: page.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getMetaConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Facebook analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }

    let pages = await getManagedPages(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetPage = pages.find((page) => page.id === query.accountId);
      if (!targetPage && !query.refresh) {
        // Reload once in case the Page was recently assigned to the Business Manager System User.
        pages = await getManagedPages(config, true);
        targetPage = pages.find((page) => page.id === query.accountId);
      }
      if (!targetPage) {
        throw new SocialAnalyticsError(
          "The requested Facebook account was not found under the configured Meta Business Manager token.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSinglePagePosts(config, targetPage, query)];
    }

    if (pages.length === 0) return [];

    return mapWithConcurrency(pages, ACCOUNT_FETCH_CONCURRENCY, async (page) => {
      try {
        return await fetchSinglePagePosts(config, page, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this Facebook Page.";
        return {
          accountId: page.id,
          accountName: page.name,
          platform: "facebook" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    pageDirectoryCache.clear();
  }
};
