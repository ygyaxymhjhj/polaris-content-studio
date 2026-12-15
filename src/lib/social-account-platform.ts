import type { SocialAccount, SocialPlatform } from "./types";

const accountPlatforms = new Map<string, SocialPlatform>([
  ["x", "x"],
  ["twitter", "x"],
  ["threads", "threads"],
  ["facebook", "facebook"],
  ["linkedin", "linkedin"],
  ["linkedin-page", "linkedin"],
  ["instagram", "instagram"],
  ["instagram-standalone", "instagram"],
  ["tiktok", "tiktok"],
  ["youtube", "youtube"]
]);

export function normalizeSocialPlatform(identifier: string | null | undefined): SocialPlatform | null {
  if (!identifier) return null;
  return accountPlatforms.get(identifier.trim().toLowerCase()) ?? null;
}

export function getSocialAccountPlatform(identifier: string): SocialPlatform | null {
  return normalizeSocialPlatform(identifier);
}

export function getSocialAccountIdentifiers(platform: string): string[] {
  const normalized = platform.trim().toLowerCase();
  const identifiers = [...accountPlatforms].filter(([, value]) => value === normalized).map(([identifier]) => identifier);
  return identifiers.length ? identifiers : [platform];
}

export function getMatchingSocialAccounts(accounts: readonly SocialAccount[], platform: SocialPlatform | null | undefined): SocialAccount[] {
  if (!platform) return [];
  const canonical = normalizeSocialPlatform(platform) ?? platform;
  return accounts.filter(account => {
    if (account.disabled || account.routingEnabled === false) return false;
    const accountPlatform = account.platform ?? normalizeSocialPlatform(account.identifier);
    return accountPlatform === canonical;
  });
}
