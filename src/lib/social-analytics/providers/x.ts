import { createHash, createHmac, randomBytes } from "node:crypto";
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
  isRecord,
  mapWithConcurrency,
  MAX_TRANSIENT_RETRIES,
  META_NUMERIC_ID_PATTERN,
  readBoundedJson,
  REQUEST_TIMEOUT_MS,
  toNonNegativeInteger,
  TRANSIENT_RETRY_DELAY_MS
} from "./meta-graph";
import {
  getPostizDatabaseCacheNamespace,
  isPostizDatabaseConfigured,
  loadXAccountsFromPostizDb,
  type PostizThreadsAccount
} from "./postiz-threads-db";

const X_API_ORIGIN = "https://api.x.com";
const X_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const X_MIN_START_TIME_MS = Date.UTC(2010, 10, 6, 0, 0, 0);
const X_END_TIME_SAFETY_BUFFER_MS = 15_000;
const X_MIN_MAX_RESULTS = 5;
const X_MAX_MAX_RESULTS = 100;
const MAX_UPSTREAM_TWEETS_PAGES = 5;
const X_TWEET_ID_PATTERN = /^\d{1,25}$/;
const X_HANDLE_PATTERN = /^[A-Za-z0-9_]{1,15}$/;

interface XConfig {
  apiKey: string;
  apiSecret: string;
  cacheNamespace: string;
}

interface RawXReferencedTweet {
  type?: unknown;
  id?: unknown;
}

interface RawXPublicMetrics {
  impression_count?: unknown;
  like_count?: unknown;
  reply_count?: unknown;
  retweet_count?: unknown;
  quote_count?: unknown;
  bookmark_count?: unknown;
}

interface RawXTweetNode {
  id?: unknown;
  created_at?: unknown;
  public_metrics?: RawXPublicMetrics;
  referenced_tweets?: unknown;
}

interface RawXTweetsResponse {
  data?: unknown;
  meta?: {
    result_count?: unknown;
    newest_id?: unknown;
    oldest_id?: unknown;
    next_token?: unknown;
  };
  errors?: unknown;
  detail?: unknown;
  title?: unknown;
}

const xDirectoryCache = new TtlCache<PostizThreadsAccount[]>(X_DIRECTORY_CACHE_TTL_MS, 16);

function getXConfig(): XConfig | null {
  if (!isPostizDatabaseConfigured()) return null;
  const apiKey = (process.env.X_API_KEY || "").trim();
  const apiSecret = (process.env.X_API_SECRET || "").trim();
  if (!apiKey || !apiSecret) return null;

  const dbNamespace = getPostizDatabaseCacheNamespace();
  const cacheNamespace = createHash("sha256")
    .update(`${apiKey}\n${apiSecret}\n${dbNamespace}`)
    .digest("hex")
    .slice(0, 16);

  return { apiKey, apiSecret, cacheNamespace };
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function signOAuth1Header(params: {
  method: string;
  url: string;
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessSecret: string;
  nonce?: string;
  timestamp?: string;
}): string {
  const parsedUrl = new URL(params.url);
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: params.consumerKey,
    oauth_nonce: params.nonce ?? randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: params.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_token: params.accessToken,
    oauth_version: "1.0"
  };

  const pairs: Array<[string, string]> = [];
  for (const [key, value] of parsedUrl.searchParams.entries()) {
    pairs.push([rfc3986Encode(key), rfc3986Encode(value)]);
  }
  for (const [key, value] of Object.entries(oauthParams)) {
    pairs.push([rfc3986Encode(key), rfc3986Encode(value)]);
  }

  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });

  const normalizedParamString = pairs.map(([key, value]) => `${key}=${value}`).join("&");
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const signatureBaseString = [
    params.method.toUpperCase(),
    rfc3986Encode(baseUrl),
    rfc3986Encode(normalizedParamString)
  ].join("&");

  const signingKey = `${rfc3986Encode(params.consumerSecret)}&${rfc3986Encode(params.accessSecret)}`;
  oauthParams.oauth_signature = createHmac("sha1", signingKey)
    .update(signatureBaseString)
    .digest("base64");

  const headerValue = Object.keys(oauthParams)
    .sort()
    .map((key) => `${rfc3986Encode(key)}="${rfc3986Encode(oauthParams[key])}"`)
    .join(", ");

  return `OAuth ${headerValue}`;
}

function parseXOAuth1TokenPair(rawToken: string): { accessToken: string; accessSecret: string } {
  const sepIndex = rawToken.indexOf(":");
  if (sepIndex <= 0 || sepIndex >= rawToken.length - 1) {
    throw new SocialAnalyticsError(
      "X account OAuth 1.0a credential in Postiz database is malformed.",
      502,
      "X_TOKEN_INVALID"
    );
  }
  const accessToken = rawToken.slice(0, sepIndex).trim();
  const accessSecret = rawToken.slice(sepIndex + 1).trim();
  if (!accessToken || !accessSecret) {
    throw new SocialAnalyticsError(
      "X account OAuth 1.0a credential in Postiz database is incomplete.",
      502,
      "X_TOKEN_INVALID"
    );
  }
  return { accessToken, accessSecret };
}

function formatXTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function buildTweetUrl(profile: string | null | undefined, tweetId: string): string {
  const handle = typeof profile === "string" ? profile.trim() : "";
  if (handle && X_HANDLE_PATTERN.test(handle)) {
    return `https://x.com/${handle}/status/${tweetId}`;
  }
  return `https://x.com/i/web/status/${tweetId}`;
}

function isExcludedReferencedTweet(rawRefs: unknown): boolean {
  if (!Array.isArray(rawRefs)) return false;
  return rawRefs.some((item) => {
    if (!isRecord(item)) return false;
    const type = (item as RawXReferencedTweet).type;
    return type === "replied_to" || type === "retweeted";
  });
}

function summarizeXApiError(status: number, payload: unknown): SocialAnalyticsError {
  if (status === 401) {
    return new SocialAnalyticsError("X OAuth credential is invalid or revoked.", 502, "X_TOKEN_INVALID");
  }
  if (status === 402) {
    return new SocialAnalyticsError(
      "X API credits or subscription quota is exhausted.",
      502,
      "X_CREDITS_DEPLETED"
    );
  }
  if (status === 403) {
    return new SocialAnalyticsError(
      "X API denied access to this account's tweets.",
      502,
      "X_PERMISSION_DENIED"
    );
  }
  if (status === 429) {
    return new SocialAnalyticsError("X API rate limit reached. Retry later.", 429, "X_RATE_LIMITED");
  }
  if (status === 400 && isRecord(payload) && typeof payload.detail === "string" && payload.detail.trim()) {
    return new SocialAnalyticsError(
      "X API rejected the query parameters.",
      400,
      "X_INVALID_REQUEST"
    );
  }
  return new SocialAnalyticsError(`X API request failed (HTTP ${status}).`, 502, "X_UPSTREAM_ERROR");
}

function isTransientXStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

async function fetchXApiJson<T>(
  config: XConfig,
  accountToken: { accessToken: string; accessSecret: string },
  url: URL
): Promise<T> {
  if (url.origin !== X_API_ORIGIN) {
    throw new SocialAnalyticsError("Unexpected X API endpoint origin.", 502, "X_UPSTREAM_ERROR");
  }

  const urlString = url.toString();
  let response: Response | null = null;
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
    try {
      // Sign each attempt with a fresh OAuth 1.0a nonce so retries cannot fail nonce-replay checks.
      const res = await fetch(urlString, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: signOAuth1Header({
            method: "GET",
            url: urlString,
            consumerKey: config.apiKey,
            consumerSecret: config.apiSecret,
            accessToken: accountToken.accessToken,
            accessSecret: accountToken.accessSecret
          })
        },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      if (isTransientXStatus(res.status) && attempt < MAX_TRANSIENT_RETRIES) {
        await res.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
        continue;
      }
      response = res;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_TRANSIENT_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
        continue;
      }
    }
  }

  if (!response) {
    void lastError;
    throw new SocialAnalyticsError("Could not reach X API. Please try again.", 502, "X_NETWORK_ERROR");
  }

  let payload: unknown;
  try {
    payload = await readBoundedJson(response);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError("X API returned an unreadable response.", 502, "X_INVALID_RESPONSE");
  }

  if (!response.ok) {
    throw summarizeXApiError(response.status, payload);
  }
  return payload as T;
}

async function getXAccountsWithMeta(config: XConfig, bypassCache = false) {
  return xDirectoryCache.getOrLoad(
    `x-accounts:${config.cacheNamespace}`,
    () => loadXAccountsFromPostizDb(),
    { bypassCache }
  );
}

async function getXAccounts(config: XConfig, bypassCache = false): Promise<PostizThreadsAccount[]> {
  const loaded = await getXAccountsWithMeta(config, bypassCache);
  return loaded.value;
}

async function fetchSingleXAccountPosts(
  config: XConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  if (query.cursor && !X_TWEET_ID_PATTERN.test(query.cursor)) {
    throw new SocialAnalyticsError(
      "Invalid cursor for X. Pass the exact nextCursor value from the previous response.",
      400,
      "INVALID_CURSOR"
    );
  }

  const untilMs = query.until.getTime();
  const effectiveSinceMs = Math.max(query.since.getTime(), X_MIN_START_TIME_MS);
  if (untilMs < X_MIN_START_TIME_MS || effectiveSinceMs >= untilMs) {
    return {
      accountId: account.id,
      accountName: account.name,
      platform: "x",
      posts: [],
      pagination: { nextCursor: null, hasMore: false }
    };
  }

  const tokenPair = parseXOAuth1TokenPair(account.accessToken);
  const sendEndTime = untilMs < Date.now() - X_END_TIME_SAFETY_BUFFER_MS;
  const startTimeParam = formatXTimestamp(new Date(effectiveSinceMs));
  const endTimeParam = sendEndTime ? formatXTimestamp(query.until) : null;

  const eligiblePosts: SocialPostItem[] = [];
  const seenIds = new Set<string>();
  let currentUntilId: string | null = query.cursor ?? null;
  let lastScannedOldestId: string | null = null;
  let hasUpstreamMore = false;

  for (let pageIndex = 0; pageIndex < MAX_UPSTREAM_TWEETS_PAGES; pageIndex++) {
    const remainingForLookahead = query.limit + 1 - eligiblePosts.length;
    const maxResults = Math.min(X_MAX_MAX_RESULTS, Math.max(X_MIN_MAX_RESULTS, remainingForLookahead));

    const url = new URL(`${X_API_ORIGIN}/2/users/${encodeURIComponent(account.id)}/tweets`);
    url.searchParams.set("max_results", String(maxResults));
    url.searchParams.set("exclude", "retweets,replies");
    url.searchParams.set("tweet.fields", "created_at,public_metrics,referenced_tweets");
    url.searchParams.set("start_time", startTimeParam);
    if (endTimeParam) {
      url.searchParams.set("end_time", endTimeParam);
    }
    if (currentUntilId) {
      url.searchParams.set("until_id", currentUntilId);
    }

    const payload = await fetchXApiJson<RawXTweetsResponse>(config, tokenPair, url);
    const rawTweets = Array.isArray(payload.data) ? (payload.data as RawXTweetNode[]) : null;

    if (!rawTweets) {
      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        const firstErr = payload.errors[0];
        const title = isRecord(firstErr) && typeof firstErr.title === "string" ? firstErr.title.trim() : "";
        const errMessage = title
          ? `X API could not read tweets for this account (${title}).`
          : "X API could not read tweets for this account.";
        throw new SocialAnalyticsError(errMessage, 502, "X_ACCOUNT_ERROR");
      }
      hasUpstreamMore = false;
      break;
    }

    let oldestRawId: string | null = null;
    for (const node of rawTweets) {
      if (!isRecord(node) || typeof node.id !== "string" || !node.id.trim()) continue;
      const tweetId = node.id.trim();
      oldestRawId = tweetId;

      if (seenIds.has(tweetId)) continue;
      if (isExcludedReferencedTweet(node.referenced_tweets)) continue;

      const publishedMs = typeof node.created_at === "string" ? Date.parse(node.created_at) : Number.NaN;
      if (!Number.isFinite(publishedMs)) continue;
      if (publishedMs < effectiveSinceMs || publishedMs > untilMs) continue;

      seenIds.add(tweetId);
      const pm = isRecord(node.public_metrics) ? (node.public_metrics as RawXPublicMetrics) : null;
      const views = toNonNegativeInteger(pm?.impression_count);
      const likes = toNonNegativeInteger(pm?.like_count);
      const comments = toNonNegativeInteger(pm?.reply_count);
      const retweets = toNonNegativeInteger(pm?.retweet_count);
      const quotes = toNonNegativeInteger(pm?.quote_count);
      const shares = retweets === null && quotes === null ? null : (retweets ?? 0) + (quotes ?? 0);

      eligiblePosts.push({
        postId: tweetId,
        url: buildTweetUrl(account.profile, tweetId),
        publishedAt: new Date(publishedMs).toISOString(),
        metrics: {
          views,
          likes,
          comments,
          shares
        }
      });
    }

    const nextToken =
      isRecord(payload.meta) && typeof payload.meta.next_token === "string" && payload.meta.next_token.trim()
        ? payload.meta.next_token.trim()
        : null;
    const metaOldestId =
      isRecord(payload.meta) && typeof payload.meta.oldest_id === "string" && X_TWEET_ID_PATTERN.test(payload.meta.oldest_id.trim())
        ? payload.meta.oldest_id.trim()
        : oldestRawId;

    if (metaOldestId) {
      lastScannedOldestId = metaOldestId;
    }
    hasUpstreamMore = Boolean(nextToken);

    if (eligiblePosts.length > query.limit) {
      break;
    }
    if (eligiblePosts.length === query.limit && hasUpstreamMore) {
      break;
    }
    if (!hasUpstreamMore || rawTweets.length === 0 || !metaOldestId || metaOldestId === currentUntilId) {
      break;
    }

    currentUntilId = metaOldestId;
  }

  const hasExtraEligible = eligiblePosts.length > query.limit;
  const posts = hasExtraEligible ? eligiblePosts.slice(0, query.limit) : eligiblePosts;
  const lastReturnedPost = posts.length > 0 ? posts[posts.length - 1] : null;
  const candidateCursor = hasExtraEligible
    ? (lastReturnedPost?.postId ?? null)
    : hasUpstreamMore
      ? (lastScannedOldestId ?? lastReturnedPost?.postId ?? null)
      : null;
  const nextCursor = candidateCursor && candidateCursor !== query.cursor ? candidateCursor : null;

  return {
    accountId: account.id,
    accountName: account.name,
    platform: "x",
    posts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

async function fetchSingleXAccountPostsWithTokenReload(
  config: XConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  try {
    return await fetchSingleXAccountPosts(config, account, query);
  } catch (error) {
    // If Postiz rotated or re-authorized a cached X OAuth token in Postgres, reload once and retry seamlessly.
    if (
      !query.refresh &&
      error instanceof SocialAnalyticsError &&
      error.code === "X_TOKEN_INVALID"
    ) {
      const refreshedAccounts = await getXAccounts(config, true);
      const refreshed = refreshedAccounts.find((item) => item.id === account.id);
      if (refreshed && refreshed.accessToken !== account.accessToken) {
        return fetchSingleXAccountPosts(config, refreshed, query);
      }
    }
    throw error;
  }
}

export const xAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "x",

  isConfigured(): boolean {
    return getXConfig() !== null;
  },

  validateAccountId(accountId: string): boolean {
    return META_NUMERIC_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getXConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "X analytics is not configured. Set POSTIZ_DATABASE_URL, X_API_KEY, and X_API_SECRET on the server.",
        503,
        "X_NOT_CONFIGURED"
      );
    }
    const loaded = await getXAccountsWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((account) => ({
        accountId: account.id,
        accountName: account.name,
        platform: "x" as const,
        canReadInsights: account.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getXConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "X analytics is not configured. Set POSTIZ_DATABASE_URL, X_API_KEY, and X_API_SECRET on the server.",
        503,
        "X_NOT_CONFIGURED"
      );
    }

    let accounts = await getXAccounts(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetAccount = accounts.find((account) => account.id === query.accountId);
      if (!targetAccount && !query.refresh) {
        accounts = await getXAccounts(config, true);
        targetAccount = accounts.find((account) => account.id === query.accountId);
      }
      if (!targetAccount) {
        throw new SocialAnalyticsError(
          "The requested X account was not found under the configured Postiz database.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSingleXAccountPostsWithTokenReload(config, targetAccount, query)];
    }

    if (accounts.length === 0) return [];

    return mapWithConcurrency(accounts, ACCOUNT_FETCH_CONCURRENCY, async (account) => {
      try {
        return await fetchSingleXAccountPostsWithTokenReload(config, account, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this X account.";
        return {
          accountId: account.id,
          accountName: account.name,
          platform: "x" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    xDirectoryCache.clear();
  }
};
