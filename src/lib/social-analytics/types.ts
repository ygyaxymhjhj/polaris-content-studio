export const SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS = ["facebook", "instagram", "threads", "linkedin", "x", "youtube"] as const;

export type SocialAnalyticsPlatform = (typeof SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS)[number];

export function isSupportedSocialAnalyticsPlatform(value: string): value is SocialAnalyticsPlatform {
  return (SUPPORTED_SOCIAL_ANALYTICS_PLATFORMS as readonly string[]).includes(value);
}

export interface SocialPostMetrics {
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

export interface SocialPostItem {
  postId: string;
  url: string | null;
  publishedAt: string | null;
  metrics: SocialPostMetrics;
}

export interface SocialAccountSummary {
  accountId: string;
  accountName: string;
  platform: SocialAnalyticsPlatform;
  canReadInsights: boolean;
}

export interface SocialAccountsQuery {
  platform: SocialAnalyticsPlatform;
  refresh?: boolean;
}

export interface SocialAccountsResponse {
  platform: SocialAnalyticsPlatform;
  fetchedAt: string;
  cached: boolean;
  accounts: SocialAccountSummary[];
}

export interface SocialAccountPostsPagination {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface SocialAccountPostsResult {
  accountId: string;
  accountName: string;
  platform: SocialAnalyticsPlatform;
  posts: SocialPostItem[];
  pagination: SocialAccountPostsPagination;
  error?: string;
}

export interface SocialPostsQuery {
  platform: SocialAnalyticsPlatform;
  accountId?: string;
  since: Date;
  until: Date;
  limit: number;
  cursor?: string;
  refresh?: boolean;
}

export interface SocialPostsResponse {
  platform: SocialAnalyticsPlatform;
  fetchedAt: string;
  cached: boolean;
  accounts: SocialAccountPostsResult[];
}

export interface SocialAnalyticsProvider {
  readonly platform: SocialAnalyticsPlatform;
  isConfigured(): boolean;
  validateAccountId(accountId: string): boolean;
  listAccounts(options?: { refresh?: boolean }): Promise<{
    accounts: SocialAccountSummary[];
    fetchedAt: string;
    cached: boolean;
  }>;
  fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]>;
  clearCache?(): void;
}

export class SocialAnalyticsError extends Error {
  constructor(
    message: string,
    public readonly status: number = 502,
    public readonly code: string = "SOCIAL_ANALYTICS_ERROR"
  ) {
    super(message);
    this.name = "SocialAnalyticsError";
  }
}
