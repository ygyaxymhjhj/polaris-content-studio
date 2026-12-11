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
  readBoundedJson,
  toNonNegativeInteger
} from "./meta-graph";
import {
  getPostizDatabaseCacheNamespace,
  isPostizDatabaseConfigured,
  loadYouTubeAccountsFromPostizDb,
  YOUTUBE_CHANNEL_ID_PATTERN,
  type PostizThreadsAccount
} from "./postiz-threads-db";

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const YOUTUBE_DATA_API_ORIGIN = "https://www.googleapis.com";
const YOUTUBE_ANALYTICS_API_ORIGIN = "https://youtubeanalytics.googleapis.com";
const YOUTUBE_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const YOUTUBE_ACCESS_TOKEN_CACHE_TTL_MS = 50 * 60 * 1000;
const YOUTUBE_UPLOADS_PLAYLIST_CACHE_TTL_MS = 30 * 60 * 1000;
const YOUTUBE_DB_TOKEN_SAFETY_BUFFER_MS = 2 * 60 * 1000;
const YOUTUBE_ANALYTICS_MIN_DATE_MS = Date.UTC(2005, 1, 14, 0, 0, 0);
const YOUTUBE_PLAYLIST_MAX_RESULTS = 50;
const YOUTUBE_ANALYTICS_BATCH_SIZE = 50;
const MAX_UPSTREAM_PLAYLIST_PAGES = 10;
const OLDER_VIDEO_STOP_TOLERANCE = 5;
const YOUTUBE_PAGE_TOKEN_PATTERN = /^[A-Za-z0-9_=-]{1,256}$/;

interface YouTubeConfig {
  clientId: string;
  clientSecret: string;
  cacheNamespace: string;
}

interface RawGoogleTokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
}

interface RawYouTubeChannelsResponse {
  items?: unknown;
}

interface RawYouTubePlaylistItem {
  contentDetails?: {
    videoId?: unknown;
    videoPublishedAt?: unknown;
  };
  snippet?: {
    publishedAt?: unknown;
  };
}

interface RawYouTubePlaylistItemsResponse {
  items?: unknown;
  nextPageToken?: unknown;
}

interface RawYouTubeVideoItem {
  id?: unknown;
  snippet?: {
    publishedAt?: unknown;
  };
  status?: {
    privacyStatus?: unknown;
  };
  statistics?: {
    viewCount?: unknown;
    likeCount?: unknown;
    commentCount?: unknown;
  };
}

interface RawYouTubeVideosResponse {
  items?: unknown;
}

interface RawYouTubeAnalyticsColumnHeader {
  name?: unknown;
}

interface RawYouTubeAnalyticsResponse {
  columnHeaders?: unknown;
  rows?: unknown;
}

const youtubeDirectoryCache = new TtlCache<PostizThreadsAccount[]>(YOUTUBE_DIRECTORY_CACHE_TTL_MS, 16);
const youtubeAccessTokenCache = new TtlCache<string>(YOUTUBE_ACCESS_TOKEN_CACHE_TTL_MS, 64);
const youtubeUploadsPlaylistCache = new TtlCache<string>(YOUTUBE_UPLOADS_PLAYLIST_CACHE_TTL_MS, 64);

function getYouTubeConfig(): YouTubeConfig | null {
  if (!isPostizDatabaseConfigured()) return null;
  const clientId = (process.env.YOUTUBE_CLIENT_ID || "").trim();
  const clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;

  const dbNamespace = getPostizDatabaseCacheNamespace();
  const cacheNamespace = createHash("sha256")
    .update(`${clientId}\n${clientSecret}\n${dbNamespace}`)
    .digest("hex")
    .slice(0, 16);

  return { clientId, clientSecret, cacheNamespace };
}

function hashShort(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseYouTubeCount(value: unknown): number | null {
  const fromNumber = toNonNegativeInteger(value);
  if (fromNumber !== null) return fromNumber;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
}

function summarizeGoogleApiError(status: number, payload: unknown, apiLabel: string): SocialAnalyticsError {
  const errObj = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
  const reasons = Array.isArray(errObj?.errors)
    ? errObj.errors
        .map((item) => (isRecord(item) && typeof item.reason === "string" ? item.reason : ""))
        .filter(Boolean)
    : [];

  if (status === 401) {
    return new SocialAnalyticsError("YouTube OAuth access token is invalid or expired.", 502, "YOUTUBE_TOKEN_INVALID");
  }
  if (status === 429 || reasons.includes("quotaExceeded") || reasons.includes("dailyLimitExceeded") || reasons.includes("rateLimitExceeded")) {
    return new SocialAnalyticsError("YouTube API quota or rate limit reached. Retry later.", 429, "YOUTUBE_RATE_LIMITED");
  }
  if (status === 403) {
    return new SocialAnalyticsError(
      `YouTube OAuth credential lacks required permissions for ${apiLabel}.`,
      502,
      "YOUTUBE_PERMISSION_DENIED"
    );
  }
  if (status === 400 && reasons.includes("invalidPageToken")) {
    return new SocialAnalyticsError(
      "Invalid cursor for YouTube. Pass the exact nextCursor value from the previous response.",
      400,
      "INVALID_CURSOR"
    );
  }
  return new SocialAnalyticsError(`${apiLabel} request failed (HTTP ${status}).`, 502, "YOUTUBE_UPSTREAM_ERROR");
}

async function exchangeGoogleRefreshToken(config: YouTubeConfig, refreshToken: string): Promise<string> {
  const tokenUrl = new URL(GOOGLE_OAUTH_TOKEN_URL);
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token"
  });

  let response: Response;
  try {
    response = await fetchWithTransientRetry(tokenUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString()
    });
  } catch {
    throw new SocialAnalyticsError("Could not reach Google OAuth token service. Please try again.", 502, "YOUTUBE_NETWORK_ERROR");
  }

  let payload: unknown;
  try {
    payload = await readBoundedJson(response);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError("Google OAuth token service returned an unreadable response.", 502, "YOUTUBE_INVALID_RESPONSE");
  }

  const parsed = isRecord(payload) ? (payload as RawGoogleTokenResponse) : null;
  if (!response.ok || typeof parsed?.access_token !== "string" || !parsed.access_token.trim()) {
    const errCode = typeof parsed?.error === "string" ? parsed.error : "";
    if (errCode === "invalid_grant" || response.status === 401) {
      throw new SocialAnalyticsError(
        "YouTube refresh token is invalid or revoked. Re-authorize this channel in Postiz.",
        502,
        "YOUTUBE_TOKEN_INVALID"
      );
    }
    throw new SocialAnalyticsError(
      `Failed to refresh YouTube OAuth access token (HTTP ${response.status}).`,
      502,
      "YOUTUBE_TOKEN_INVALID"
    );
  }

  return parsed.access_token.trim();
}

async function resolveChannelAccessToken(
  config: YouTubeConfig,
  account: PostizThreadsAccount,
  options?: { forceRefresh?: boolean }
): Promise<string> {
  const forceRefresh = Boolean(options?.forceRefresh);

  // If Postiz DB already holds a fresh non-expired access token, use it directly unless forced.
  if (!forceRefresh && account.accessToken && account.tokenExpiration) {
    const expMs = Date.parse(account.tokenExpiration);
    if (Number.isFinite(expMs) && expMs > Date.now() + YOUTUBE_DB_TOKEN_SAFETY_BUFFER_MS) {
      return account.accessToken;
    }
  }

  const refreshToken = typeof account.refreshToken === "string" ? account.refreshToken.trim() : "";
  if (!refreshToken) {
    if (!forceRefresh && account.accessToken) {
      return account.accessToken;
    }
    throw new SocialAnalyticsError(
      "YouTube account is missing a refresh token in Postiz database.",
      502,
      "YOUTUBE_TOKEN_INVALID"
    );
  }

  const cacheKey = `yt-token:${config.cacheNamespace}:${account.id}:${hashShort(refreshToken)}`;
  const loaded = await youtubeAccessTokenCache.getOrLoad(
    cacheKey,
    () => exchangeGoogleRefreshToken(config, refreshToken),
    { bypassCache: forceRefresh }
  );
  return loaded.value;
}

async function fetchGoogleApiJson<T>(
  url: URL,
  accessToken: string,
  expectedOrigin: string,
  apiLabel: string
): Promise<T> {
  if (url.origin !== expectedOrigin) {
    throw new SocialAnalyticsError(`Refused unexpected ${apiLabel} URL.`, 502, "YOUTUBE_UPSTREAM_ERROR");
  }

  let response: Response;
  try {
    response = await fetchWithTransientRetry(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`
      }
    });
  } catch {
    throw new SocialAnalyticsError(`Could not reach ${apiLabel}. Please try again.`, 502, "YOUTUBE_NETWORK_ERROR");
  }

  let payload: unknown;
  try {
    payload = await readBoundedJson(response);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError(`${apiLabel} returned an unreadable response.`, 502, "YOUTUBE_INVALID_RESPONSE");
  }

  if (!response.ok) {
    throw summarizeGoogleApiError(response.status, payload, apiLabel);
  }
  return payload as T;
}

async function getYouTubeAccountsWithMeta(config: YouTubeConfig, bypassCache = false) {
  return youtubeDirectoryCache.getOrLoad(
    `yt-accounts:${config.cacheNamespace}`,
    () => loadYouTubeAccountsFromPostizDb(),
    { bypassCache }
  );
}

async function getYouTubeAccounts(config: YouTubeConfig, bypassCache = false): Promise<PostizThreadsAccount[]> {
  const loaded = await getYouTubeAccountsWithMeta(config, bypassCache);
  return loaded.value;
}

async function getUploadsPlaylistId(
  config: YouTubeConfig,
  channelId: string,
  accessToken: string,
  bypassCache = false
): Promise<string> {
  const cacheKey = `yt-uploads:${config.cacheNamespace}:${channelId}`;
  const loaded = await youtubeUploadsPlaylistCache.getOrLoad(
    cacheKey,
    async () => {
      const url = new URL(`${YOUTUBE_DATA_API_ORIGIN}/youtube/v3/channels`);
      url.searchParams.set("part", "contentDetails");
      url.searchParams.set("id", channelId);
      const payload = await fetchGoogleApiJson<RawYouTubeChannelsResponse>(
        url,
        accessToken,
        YOUTUBE_DATA_API_ORIGIN,
        "YouTube Data API"
      );
      const items = Array.isArray(payload.items) ? payload.items : [];
      const first = items[0];
      const uploadsId =
        isRecord(first) &&
        isRecord(first.contentDetails) &&
        isRecord(first.contentDetails.relatedPlaylists) &&
        typeof first.contentDetails.relatedPlaylists.uploads === "string"
          ? first.contentDetails.relatedPlaylists.uploads.trim()
          : "";
      if (!uploadsId) {
        throw new SocialAnalyticsError(
          "Could not locate the uploads playlist for this YouTube channel.",
          502,
          "YOUTUBE_UPSTREAM_ERROR"
        );
      }
      return uploadsId;
    },
    { bypassCache }
  );
  return loaded.value;
}

async function fetchVideosByIds(
  videoIds: string[],
  accessToken: string
): Promise<Map<string, RawYouTubeVideoItem>> {
  const byId = new Map<string, RawYouTubeVideoItem>();
  if (videoIds.length === 0) return byId;

  const url = new URL(`${YOUTUBE_DATA_API_ORIGIN}/youtube/v3/videos`);
  url.searchParams.set("part", "snippet,statistics,status");
  url.searchParams.set("id", videoIds.join(","));

  const payload = await fetchGoogleApiJson<RawYouTubeVideosResponse>(
    url,
    accessToken,
    YOUTUBE_DATA_API_ORIGIN,
    "YouTube Data API"
  );
  const items = Array.isArray(payload.items) ? (payload.items as RawYouTubeVideoItem[]) : [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    byId.set(item.id.trim(), item);
  }
  return byId;
}

async function enrichSharesFromYouTubeAnalytics(
  channelId: string,
  posts: SocialPostItem[],
  accessToken: string
): Promise<void> {
  if (posts.length === 0) return;

  // Compute safe date bounds covering the earliest matched video up through today UTC.
  let earliestMs = Date.now();
  for (const post of posts) {
    if (!post.publishedAt) continue;
    const ms = Date.parse(post.publishedAt);
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
    }
  }
  const startDateMs = Math.max(YOUTUBE_ANALYTICS_MIN_DATE_MS, earliestMs - 24 * 60 * 60 * 1000);
  const startDate = formatUtcDate(new Date(startDateMs));
  const endDate = formatUtcDate(new Date(Math.max(Date.now(), startDateMs)));

  for (let offset = 0; offset < posts.length; offset += YOUTUBE_ANALYTICS_BATCH_SIZE) {
    const chunk = posts.slice(offset, offset + YOUTUBE_ANALYTICS_BATCH_SIZE);
    const ids = chunk.map((item) => item.postId);

    const url = new URL(`${YOUTUBE_ANALYTICS_API_ORIGIN}/v2/reports`);
    url.searchParams.set("ids", `channel==${channelId}`);
    url.searchParams.set("startDate", startDate);
    url.searchParams.set("endDate", endDate);
    url.searchParams.set("metrics", "shares");
    url.searchParams.set("dimensions", "video");
    url.searchParams.set("filters", `video==${ids.join(",")}`);

    try {
      const payload = await fetchGoogleApiJson<RawYouTubeAnalyticsResponse>(
        url,
        accessToken,
        YOUTUBE_ANALYTICS_API_ORIGIN,
        "YouTube Analytics API"
      );

      const headers = Array.isArray(payload.columnHeaders)
        ? (payload.columnHeaders as RawYouTubeAnalyticsColumnHeader[])
        : [];
      const videoColIdx = headers.findIndex((col) => isRecord(col) && col.name === "video");
      const sharesColIdx = headers.findIndex((col) => isRecord(col) && col.name === "shares");
      if (videoColIdx < 0 || sharesColIdx < 0) {
        continue;
      }

      const sharesByVideoId = new Map<string, number>();
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const vid = typeof row[videoColIdx] === "string" ? row[videoColIdx].trim() : "";
        if (!vid) continue;
        const shares = toNonNegativeInteger(row[sharesColIdx]);
        if (shares !== null) {
          sharesByVideoId.set(vid, shares);
        }
      }

      // Analytics succeeded: absent videos (e.g. newly published or zero interactions) default to 0.
      for (const post of chunk) {
        post.metrics.shares = sharesByVideoId.get(post.postId) ?? 0;
      }
    } catch {
      // Gracefully degrade shares to null while keeping real-time views/likes/comments intact.
      for (const post of chunk) {
        post.metrics.shares = null;
      }
    }
  }
}

async function fetchSingleYouTubeChannelPosts(
  config: YouTubeConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery,
  options?: { forceRefreshToken?: boolean }
): Promise<SocialAccountPostsResult> {
  if (query.cursor && !YOUTUBE_PAGE_TOKEN_PATTERN.test(query.cursor)) {
    throw new SocialAnalyticsError(
      "Invalid cursor for YouTube. Pass the exact nextCursor value from the previous response.",
      400,
      "INVALID_CURSOR"
    );
  }

  const accessToken = await resolveChannelAccessToken(config, account, {
    forceRefresh: Boolean(options?.forceRefreshToken)
  });
  const uploadsPlaylistId = await getUploadsPlaylistId(
    config,
    account.id,
    accessToken,
    Boolean(query.refresh)
  );

  const sinceMs = query.since.getTime();
  const untilMs = query.until.getTime();
  const matchedPosts: SocialPostItem[] = [];
  const seenIds = new Set<string>();
  let pageToken: string | undefined = query.cursor;
  let lastNextPageToken: string | null = null;
  let reachedBeforeSince = false;
  let consecutiveOlderCount = 0;

  for (let pageIndex = 0; pageIndex < MAX_UPSTREAM_PLAYLIST_PAGES; pageIndex++) {
    const remainingNeeded = query.limit - matchedPosts.length;
    if (remainingNeeded <= 0) break;

    const pageSize = Math.min(YOUTUBE_PLAYLIST_MAX_RESULTS, remainingNeeded);
    const plUrl = new URL(`${YOUTUBE_DATA_API_ORIGIN}/youtube/v3/playlistItems`);
    plUrl.searchParams.set("part", "snippet,contentDetails");
    plUrl.searchParams.set("playlistId", uploadsPlaylistId);
    plUrl.searchParams.set("maxResults", String(pageSize));
    if (pageToken) {
      plUrl.searchParams.set("pageToken", pageToken);
    }

    let plPayload: RawYouTubePlaylistItemsResponse;
    try {
      plPayload = await fetchGoogleApiJson<RawYouTubePlaylistItemsResponse>(
        plUrl,
        accessToken,
        YOUTUBE_DATA_API_ORIGIN,
        "YouTube Data API"
      );
    } catch (error) {
      // Channels with zero uploads return 404 playlistNotFound on the uploads playlist.
      if (error instanceof SocialAnalyticsError && error.message.includes("HTTP 404")) {
        lastNextPageToken = null;
        break;
      }
      throw error;
    }

    const rawItems = Array.isArray(plPayload.items) ? (plPayload.items as RawYouTubePlaylistItem[]) : [];
    const nextToken =
      typeof plPayload.nextPageToken === "string" && plPayload.nextPageToken.trim()
        ? plPayload.nextPageToken.trim()
        : null;
    lastNextPageToken = nextToken;

    if (rawItems.length === 0) {
      lastNextPageToken = null;
      break;
    }

    const batchVideoIds: string[] = [];
    for (const item of rawItems) {
      const vid =
        isRecord(item) && isRecord(item.contentDetails) && typeof item.contentDetails.videoId === "string"
          ? item.contentDetails.videoId.trim()
          : "";
      if (vid && !seenIds.has(vid)) {
        batchVideoIds.push(vid);
      }
    }

    const videosById = await fetchVideosByIds(batchVideoIds, accessToken);

    for (const item of rawItems) {
      const vid =
        isRecord(item) && isRecord(item.contentDetails) && typeof item.contentDetails.videoId === "string"
          ? item.contentDetails.videoId.trim()
          : "";
      if (!vid || seenIds.has(vid)) continue;
      seenIds.add(vid);

      const video = videosById.get(vid);
      if (!video) continue;

      const rawPublished =
        (typeof video.snippet?.publishedAt === "string" ? video.snippet.publishedAt : null) ??
        (isRecord(item.contentDetails) && typeof item.contentDetails.videoPublishedAt === "string"
          ? item.contentDetails.videoPublishedAt
          : null) ??
        (isRecord(item.snippet) && typeof item.snippet.publishedAt === "string" ? item.snippet.publishedAt : null);
      const publishedMs = rawPublished ? Date.parse(rawPublished) : Number.NaN;
      if (!Number.isFinite(publishedMs)) continue;

      if (publishedMs < sinceMs) {
        consecutiveOlderCount++;
        if (consecutiveOlderCount >= OLDER_VIDEO_STOP_TOLERANCE) {
          reachedBeforeSince = true;
          break;
        }
        continue;
      }
      consecutiveOlderCount = 0;

      if (publishedMs > untilMs) {
        continue;
      }

      // Only include publicly visible videos (both regular videos and Shorts).
      const privacyStatus = typeof video.status?.privacyStatus === "string" ? video.status.privacyStatus : "";
      if (privacyStatus !== "public") {
        continue;
      }

      const stats = isRecord(video.statistics) ? video.statistics : null;
      matchedPosts.push({
        postId: vid,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(vid)}`,
        publishedAt: new Date(publishedMs).toISOString(),
        metrics: {
          views: parseYouTubeCount(stats?.viewCount),
          likes: parseYouTubeCount(stats?.likeCount),
          comments: parseYouTubeCount(stats?.commentCount),
          shares: null
        }
      });

      if (matchedPosts.length >= query.limit) {
        break;
      }
    }

    if (reachedBeforeSince || matchedPosts.length >= query.limit || !nextToken) {
      break;
    }

    pageToken = nextToken;
  }

  matchedPosts.sort((a, b) => {
    const timeA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const timeB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return timeB - timeA;
  });

  if (matchedPosts.length > 0 && account.canReadInsights) {
    await enrichSharesFromYouTubeAnalytics(account.id, matchedPosts, accessToken);
  }

  const nextCursor = !reachedBeforeSince && lastNextPageToken ? lastNextPageToken : null;

  return {
    accountId: account.id,
    accountName: account.name,
    platform: "youtube",
    posts: matchedPosts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

async function fetchSingleYouTubeChannelPostsWithRecovery(
  config: YouTubeConfig,
  account: PostizThreadsAccount,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  try {
    return await fetchSingleYouTubeChannelPosts(config, account, query);
  } catch (error) {
    // On 401/invalid token, reload Postiz DB (in case channel was re-authorized) and force a fresh OAuth refresh once.
    if (error instanceof SocialAnalyticsError && error.code === "YOUTUBE_TOKEN_INVALID") {
      const refreshedAccounts = await getYouTubeAccounts(config, true);
      const latestAccount = refreshedAccounts.find((item) => item.id === account.id) ?? account;
      return fetchSingleYouTubeChannelPosts(config, latestAccount, query, { forceRefreshToken: true });
    }
    throw error;
  }
}

export const youtubeAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "youtube",

  isConfigured(): boolean {
    return getYouTubeConfig() !== null;
  },

  validateAccountId(accountId: string): boolean {
    return YOUTUBE_CHANNEL_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getYouTubeConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "YouTube analytics is not configured. Set POSTIZ_DATABASE_URL, YOUTUBE_CLIENT_ID, and YOUTUBE_CLIENT_SECRET on the server.",
        503,
        "YOUTUBE_NOT_CONFIGURED"
      );
    }
    const loaded = await getYouTubeAccountsWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((account) => ({
        accountId: account.id,
        accountName: account.name,
        platform: "youtube" as const,
        canReadInsights: account.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getYouTubeConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "YouTube analytics is not configured. Set POSTIZ_DATABASE_URL, YOUTUBE_CLIENT_ID, and YOUTUBE_CLIENT_SECRET on the server.",
        503,
        "YOUTUBE_NOT_CONFIGURED"
      );
    }

    let accounts = await getYouTubeAccounts(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetAccount = accounts.find((account) => account.id === query.accountId);
      if (!targetAccount && !query.refresh) {
        accounts = await getYouTubeAccounts(config, true);
        targetAccount = accounts.find((account) => account.id === query.accountId);
      }
      if (!targetAccount) {
        throw new SocialAnalyticsError(
          "The requested YouTube channel was not found under the configured Postiz database.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSingleYouTubeChannelPostsWithRecovery(config, targetAccount, query)];
    }

    if (accounts.length === 0) return [];

    return mapWithConcurrency(accounts, ACCOUNT_FETCH_CONCURRENCY, async (account) => {
      try {
        return await fetchSingleYouTubeChannelPostsWithRecovery(config, account, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load videos for this YouTube channel.";
        return {
          accountId: account.id,
          accountName: account.name,
          platform: "youtube" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    youtubeDirectoryCache.clear();
    youtubeAccessTokenCache.clear();
    youtubeUploadsPlaylistCache.clear();
  }
};
