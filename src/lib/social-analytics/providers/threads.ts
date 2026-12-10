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
  extractInsightMetricsFromPayload,
  fetchGraphJson,
  isRecord,
  mapWithConcurrency,
  META_GRAPH_VERSION_PATTERN,
  META_NUMERIC_ID_PATTERN,
  normalizeHttpUrl,
  normalizeIsoTimestamp,
  type RawGraphError
} from "./meta-graph";
import {
  getPostizDatabaseCacheNamespace,
  isPostizDatabaseConfigured,
  loadThreadsAccountsFromPostizDb
} from "./postiz-threads-db";

const THREADS_GRAPH_ORIGIN = "https://graph.threads.net";
const DEFAULT_THREADS_API_VERSION = "v1.0";
// Meta Threads API rejects `since` timestamps earlier than April 13, 2024 00:00:00 UTC.
const THREADS_MIN_SINCE_UNIX = 1712991600;
const THREADS_INSIGHTS_CONCURRENCY = 6;
// Keep the Threads account directory cache short (5 min) so newly connected Postiz accounts
// and Postiz-rotated tokens are picked up promptly without hammering Postgres or Meta.
const THREADS_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;

interface ThreadsConfig {
  usePostizDb: boolean;
  envTokens: string[];
  version: string;
  cacheNamespace: string;
}

interface ThreadsManagedAccount {
  id: string;
  name: string;
  accessToken: string;
  canReadInsights: boolean;
  source: "postiz_db" | "env";
}

interface RawThreadsProfileResponse {
  id?: unknown;
  username?: unknown;
  name?: unknown;
  error?: RawGraphError;
}

interface RawThreadsMediaNode {
  id?: unknown;
  permalink?: unknown;
  timestamp?: unknown;
  media_type?: unknown;
}

interface RawThreadsListResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    next?: unknown;
  };
  error?: RawGraphError;
}

const threadsAccountDirectoryCache = new TtlCache<ThreadsManagedAccount[]>(THREADS_DIRECTORY_CACHE_TTL_MS, 16);

function parseThreadsEnvTokens(): string[] {
  const combined = [process.env.THREADS_ACCESS_TOKENS || "", process.env.THREADS_ACCESS_TOKEN || ""]
    .filter(Boolean)
    .join(",");
  if (!combined.trim()) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of combined.split(/[\s,;]+/)) {
    const token = part.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function getThreadsConfig(): ThreadsConfig | null {
  const usePostizDb = isPostizDatabaseConfigured();
  const envTokens = parseThreadsEnvTokens();
  if (!usePostizDb && envTokens.length === 0) return null;

  const configuredVersion = (process.env.THREADS_GRAPH_API_VERSION || "").trim();
  const version = configuredVersion || DEFAULT_THREADS_API_VERSION;
  if (!META_GRAPH_VERSION_PATTERN.test(version)) {
    throw new SocialAnalyticsError(
      "THREADS_GRAPH_API_VERSION is invalid. Expected format like v1.0.",
      503,
      "THREADS_CONFIG_INVALID"
    );
  }

  const dbNamespace = usePostizDb ? getPostizDatabaseCacheNamespace() : "none";
  const cacheNamespace = createHash("sha256")
    .update(`${version}\n${dbNamespace}\n${envTokens.join("\n")}`)
    .digest("hex")
    .slice(0, 16);

  return { usePostizDb, envTokens, version, cacheNamespace };
}

async function loadThreadsAccountsFromEnv(
  config: ThreadsConfig
): Promise<{ accounts: ThreadsManagedAccount[]; firstError: SocialAnalyticsError | null }> {
  if (config.envTokens.length === 0) {
    return { accounts: [], firstError: null };
  }

  const profileUrl = new URL(`${THREADS_GRAPH_ORIGIN}/${config.version}/me`);
  profileUrl.searchParams.set("fields", "id,username,name");

  const results = await mapWithConcurrency(config.envTokens, ACCOUNT_FETCH_CONCURRENCY, async (token) => {
    try {
      const profile = await fetchGraphJson<RawThreadsProfileResponse>(
        profileUrl,
        token,
        "this Threads account",
        THREADS_GRAPH_ORIGIN
      );
      const id = typeof profile.id === "string" ? profile.id.trim() : "";
      if (!id || !META_NUMERIC_ID_PATTERN.test(id)) {
        return {
          ok: false as const,
          error: new SocialAnalyticsError("Threads API returned an invalid user profile.", 502, "META_UPSTREAM_ERROR")
        };
      }
      const username = typeof profile.username === "string" && profile.username.trim()
        ? profile.username.trim()
        : null;
      const displayName = typeof profile.name === "string" && profile.name.trim()
        ? profile.name.trim()
        : null;
      return {
        ok: true as const,
        account: {
          id,
          name: username ?? displayName ?? id,
          accessToken: token,
          canReadInsights: true,
          source: "env" as const
        }
      };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof SocialAnalyticsError
          ? error
          : new SocialAnalyticsError("Could not reach Threads API. Please try again.", 502, "META_NETWORK_ERROR")
      };
    }
  });

  const accounts: ThreadsManagedAccount[] = [];
  let firstError: SocialAnalyticsError | null = null;
  for (const result of results) {
    if (result.ok) {
      accounts.push(result.account);
    } else if (!firstError) {
      firstError = result.error;
    }
  }
  return { accounts, firstError };
}

async function loadThreadsAccounts(config: ThreadsConfig): Promise<ThreadsManagedAccount[]> {
  const accountsById = new Map<string, ThreadsManagedAccount>();

  if (config.usePostizDb) {
    const dbAccounts = await loadThreadsAccountsFromPostizDb();
    for (const account of dbAccounts) {
      if (!accountsById.has(account.id)) {
        accountsById.set(account.id, { ...account, source: "postiz_db" });
      }
    }
  }

  const envLoaded = await loadThreadsAccountsFromEnv(config);
  for (const account of envLoaded.accounts) {
    if (!accountsById.has(account.id)) {
      accountsById.set(account.id, account);
    }
  }

  if (accountsById.size === 0 && envLoaded.firstError) {
    throw envLoaded.firstError;
  }

  return Array.from(accountsById.values());
}

async function getThreadsAccountsWithMeta(config: ThreadsConfig, bypassCache: boolean) {
  return threadsAccountDirectoryCache.getOrLoad(
    `threads:accounts:${config.cacheNamespace}`,
    () => loadThreadsAccounts(config),
    { bypassCache }
  );
}

async function getThreadsAccounts(config: ThreadsConfig, bypassCache: boolean): Promise<ThreadsManagedAccount[]> {
  const result = await getThreadsAccountsWithMeta(config, bypassCache);
  return result.value;
}

function applyThreadsInsightMetrics(post: SocialPostItem, metricsMap: Map<string, number>): void {
  const views = metricsMap.get("views");
  if (views !== undefined) post.metrics.views = views;

  const likes = metricsMap.get("likes");
  if (likes !== undefined) post.metrics.likes = likes;

  const replies = metricsMap.get("replies");
  if (replies !== undefined) post.metrics.comments = replies;

  const reposts = metricsMap.get("reposts");
  const quotes = metricsMap.get("quotes");
  if (reposts !== undefined || quotes !== undefined) {
    post.metrics.shares = (reposts ?? 0) + (quotes ?? 0);
  }
}

async function fetchSingleThreadPostInsights(
  config: ThreadsConfig,
  accessToken: string,
  post: SocialPostItem
): Promise<void> {
  const baseUrl = `${THREADS_GRAPH_ORIGIN}/${config.version}/${encodeURIComponent(post.postId)}/insights`;
  const primaryUrl = new URL(baseUrl);
  primaryUrl.searchParams.set("metric", "views,likes,replies,reposts,quotes");

  try {
    const payload = await fetchGraphJson<unknown>(
      primaryUrl,
      accessToken,
      "this Threads account",
      THREADS_GRAPH_ORIGIN
    );
    const metricsMap = extractInsightMetricsFromPayload(payload);
    if (metricsMap) applyThreadsInsightMetrics(post, metricsMap);
    return;
  } catch (error) {
    // If the combined request fails with an upstream 400 (e.g. `views` unavailable on a specific post),
    // retry once with the core engagement metrics so likes/comments/shares are still populated.
    if (!(error instanceof SocialAnalyticsError) || error.code !== "META_UPSTREAM_ERROR") {
      return;
    }
  }

  try {
    const fallbackUrl = new URL(baseUrl);
    fallbackUrl.searchParams.set("metric", "likes,replies,reposts,quotes");
    const payload = await fetchGraphJson<unknown>(
      fallbackUrl,
      accessToken,
      "this Threads account",
      THREADS_GRAPH_ORIGIN
    );
    const metricsMap = extractInsightMetricsFromPayload(payload);
    if (metricsMap) applyThreadsInsightMetrics(post, metricsMap);
  } catch {
    // Per-post insights failures degrade gracefully to null metrics rather than failing the whole account.
  }
}

async function fetchSingleThreadsAccountPosts(
  config: ThreadsConfig,
  account: ThreadsManagedAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  const untilSec = Math.floor(query.until.getTime() / 1000);
  if (untilSec < THREADS_MIN_SINCE_UNIX) {
    return {
      accountId: account.id,
      accountName: account.name,
      platform: "threads",
      posts: [],
      pagination: { nextCursor: null, hasMore: false }
    };
  }

  const sinceSec = Math.max(THREADS_MIN_SINCE_UNIX, Math.floor(query.since.getTime() / 1000));
  const threadsUrl = new URL(`${THREADS_GRAPH_ORIGIN}/${config.version}/${encodeURIComponent(account.id)}/threads`);
  threadsUrl.searchParams.set("fields", "id,permalink,timestamp,media_type");
  threadsUrl.searchParams.set("since", String(sinceSec));
  threadsUrl.searchParams.set("until", String(untilSec));
  threadsUrl.searchParams.set("limit", String(query.limit));
  if (query.cursor) {
    threadsUrl.searchParams.set("after", query.cursor);
  }

  const payload = await fetchGraphJson<RawThreadsListResponse>(
    threadsUrl,
    account.accessToken,
    "this Threads account",
    THREADS_GRAPH_ORIGIN
  );

  const rawItems = Array.isArray(payload.data)
    ? payload.data.filter((item): item is RawThreadsMediaNode => {
        if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) return false;
        // Skip REPOST_FACADE items (reposts of other users' posts; Threads returns empty insights for them).
        if (typeof item.media_type === "string" && item.media_type.toUpperCase() === "REPOST_FACADE") {
          return false;
        }
        return true;
      })
    : [];

  const posts: SocialPostItem[] = rawItems.map((node) => ({
    postId: String(node.id).trim(),
    url: normalizeHttpUrl(node.permalink),
    publishedAt: normalizeIsoTimestamp(node.timestamp),
    metrics: {
      views: null,
      likes: null,
      comments: null,
      shares: null
    }
  }));

  if (posts.length > 0 && account.canReadInsights) {
    await mapWithConcurrency(posts, THREADS_INSIGHTS_CONCURRENCY, (post) =>
      fetchSingleThreadPostInsights(config, account.accessToken, post)
    );
  }

  const hasNextPage = typeof payload.paging?.next === "string" && Boolean(payload.paging.next.trim());
  const nextCursor = hasNextPage && typeof payload.paging?.cursors?.after === "string" && payload.paging.cursors.after.trim()
    ? payload.paging.cursors.after.trim()
    : null;

  return {
    accountId: account.id,
    accountName: account.name,
    platform: "threads",
    posts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

async function fetchSingleThreadsAccountPostsWithTokenReload(
  config: ThreadsConfig,
  account: ThreadsManagedAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  try {
    return await fetchSingleThreadsAccountPosts(config, account, query);
  } catch (error) {
    // If Postiz rotated a cached token in Postgres, reload the directory once and retry seamlessly.
    if (
      account.source === "postiz_db" &&
      !query.refresh &&
      error instanceof SocialAnalyticsError &&
      error.code === "META_TOKEN_INVALID"
    ) {
      const refreshedAccounts = await getThreadsAccounts(config, true);
      const refreshed = refreshedAccounts.find((item) => item.id === account.id);
      if (refreshed && refreshed.accessToken !== account.accessToken) {
        return fetchSingleThreadsAccountPosts(config, refreshed, query);
      }
    }
    throw error;
  }
}

export const threadsAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "threads",

  isConfigured(): boolean {
    return isPostizDatabaseConfigured() || parseThreadsEnvTokens().length > 0;
  },

  validateAccountId(accountId: string): boolean {
    return META_NUMERIC_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getThreadsConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Threads analytics is not configured. Set POSTIZ_DATABASE_URL or THREADS_ACCESS_TOKENS on the server.",
        503,
        "THREADS_NOT_CONFIGURED"
      );
    }
    const loaded = await getThreadsAccountsWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((account) => ({
        accountId: account.id,
        accountName: account.name,
        platform: "threads" as const,
        canReadInsights: account.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getThreadsConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Threads analytics is not configured. Set POSTIZ_DATABASE_URL or THREADS_ACCESS_TOKENS on the server.",
        503,
        "THREADS_NOT_CONFIGURED"
      );
    }

    let accounts = await getThreadsAccounts(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetAccount = accounts.find((account) => account.id === query.accountId);
      if (!targetAccount && !query.refresh) {
        accounts = await getThreadsAccounts(config, true);
        targetAccount = accounts.find((account) => account.id === query.accountId);
      }
      if (!targetAccount) {
        throw new SocialAnalyticsError(
          "The requested Threads account was not found under the configured Postiz database or Threads tokens.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSingleThreadsAccountPostsWithTokenReload(config, targetAccount, query)];
    }

    if (accounts.length === 0) return [];

    return mapWithConcurrency(accounts, ACCOUNT_FETCH_CONCURRENCY, async (account) => {
      try {
        return await fetchSingleThreadsAccountPostsWithTokenReload(config, account, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this Threads account.";
        return {
          accountId: account.id,
          accountName: account.name,
          platform: "threads" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    threadsAccountDirectoryCache.clear();
  }
};
