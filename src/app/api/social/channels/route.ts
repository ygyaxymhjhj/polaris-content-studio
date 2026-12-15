import { NextResponse } from "next/server";
import { fetchPostizIntegrations, getPostizUiUrl, isPostizOAuthConfigured } from "@/lib/postiz";
import { listConfiguredEngines } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, type PublishingEngineAdapter } from "@/lib/publishing-engines/types";
import { currentUser, unauthorized } from "@/lib/auth";
import { isAccountAssignedTo, listSocialAccounts, makeLocalIntegrationId, syncSocialAccounts } from "@/lib/social-accounts";
import { normalizeSocialPlatform } from "@/lib/social-account-platform";
import type { EngineHealth, SocialAccount } from "@/lib/types";

export const dynamic = "force-dynamic";

type EngineLoadResult = {
  health: EngineHealth;
  accounts: SocialAccount[];
};

async function loadFromAdapter(adapter: PublishingEngineAdapter): Promise<EngineLoadResult> {
  const result = await adapter.listChannels();
  const accounts: SocialAccount[] = result.accounts.map((channel) => {
    const id = makeLocalIntegrationId(adapter.id, channel.externalId);
    return {
      id,
      name: channel.name,
      identifier: channel.rawProvider,
      ...(channel.platform ? { platform: channel.platform } : {}),
      picture: channel.picture,
      disabled: channel.disabled,
      ...(channel.disabledReason ? { disabledReason: channel.disabledReason } : {}),
      engineId: adapter.id,
      engineType: adapter.type,
      engineLabel: adapter.label,
      externalAccountId: channel.externalId,
      handle: channel.handle ?? null,
      nativeAccountId: channel.nativeAccountId ?? null,
      requiresReminder: Boolean(channel.requiresReminder)
    };
  });
  return {
    health: {
      id: adapter.id,
      type: adapter.type,
      label: adapter.label,
      configured: true,
      ok: !result.error,
      uiUrl: adapter.getUiUrl(),
      oauthConfigured: adapter.isOAuthConfigured(),
      supportsDirectOAuth: adapter.capabilities.supportsDirectOAuth,
      ...(result.error ? { error: result.error } : {}),
      accountCount: accounts.length
    },
    accounts
  };
}

/**
 * Channels stay live from each configured publishing engine and are decorated with local assignments
 * and routing metadata. A failure in one engine degrades only that engine without hiding accounts
 * hosted on healthy engines.
 */
export async function GET() {
  const auth = await currentUser();
  if (!auth) return unauthorized();
  const headers = { "Cache-Control": "no-store" };

  // Query legacy default Postiz via @/lib/postiz (preserves test injection & backward compatibility)
  // plus every additional configured engine (Buffer, Postiz #2, etc.) concurrently.
  const extraAdapters = listConfiguredEngines().filter((engine) => engine.id !== DEFAULT_POSTIZ_ENGINE_ID);
  const postizLabel = (process.env.POSTIZ_ENGINE_LABEL || "").trim() || "Primary Console";
  const postizUiUrl = getPostizUiUrl();
  const postizOAuthConfigured = isPostizOAuthConfigured();

  const tasks: Array<Promise<EngineLoadResult | null>> = [
    fetchPostizIntegrations().then((result): EngineLoadResult | null => {
      if (!result.configured) return null;
      const accounts: SocialAccount[] = result.accounts.map((account) => {
        const externalId = account.externalAccountId || account.id;
        const platform = account.platform ?? normalizeSocialPlatform(account.identifier) ?? undefined;
        return {
          ...account,
          id: makeLocalIntegrationId(DEFAULT_POSTIZ_ENGINE_ID, externalId),
          ...(platform ? { platform } : {}),
          engineId: DEFAULT_POSTIZ_ENGINE_ID,
          engineType: "postiz",
          engineLabel: postizLabel,
          externalAccountId: externalId
        };
      });
      return {
        health: {
          id: DEFAULT_POSTIZ_ENGINE_ID,
          type: "postiz",
          label: postizLabel,
          configured: true,
          ok: !result.error,
          uiUrl: postizUiUrl,
          oauthConfigured: postizOAuthConfigured,
          supportsDirectOAuth: true,
          ...(result.error ? { error: result.error } : {}),
          accountCount: accounts.length
        },
        accounts
      };
    }),
    ...extraAdapters.map((adapter) => loadFromAdapter(adapter))
  ];

  const settled = await Promise.allSettled(tasks);
  const engines: EngineHealth[] = [];
  const liveAccounts: SocialAccount[] = [];
  for (let index = 0; index < settled.length; index++) {
    const outcome = settled[index];
    if (outcome.status === "fulfilled") {
      if (!outcome.value) continue;
      engines.push(outcome.value.health);
      if (outcome.value.health.ok) liveAccounts.push(...outcome.value.accounts);
    } else {
      const adapter = index === 0 ? null : extraAdapters[index - 1];
      const message = outcome.reason instanceof Error ? outcome.reason.message : "Failed to connect";
      engines.push({
        id: adapter?.id ?? DEFAULT_POSTIZ_ENGINE_ID,
        type: adapter?.type ?? "postiz",
        label: adapter?.label ?? postizLabel,
        configured: true,
        ok: false,
        uiUrl: adapter ? adapter.getUiUrl() : postizUiUrl,
        oauthConfigured: adapter ? adapter.isOAuthConfigured() : postizOAuthConfigured,
        supportsDirectOAuth: adapter ? adapter.capabilities.supportsDirectOAuth : true,
        error: message,
        accountCount: 0
      });
    }
  }

  const configured = engines.length > 0;
  const uiUrl = engines.find((engine) => engine.uiUrl)?.uiUrl ?? postizUiUrl;
  const oauthConfigured = engines.some((engine) => engine.oauthConfigured);
  const failedEngines = engines.filter((engine) => !engine.ok);
  const healthyEngines = engines.filter((engine) => engine.ok);

  if (!configured) {
    return NextResponse.json({ configured: false, accounts: [], engines: [], uiUrl, oauthConfigured }, { headers });
  }
  if (!healthyEngines.length) {
    // Every configured engine is unreachable: fail closed rather than falling back to registry rows.
    const error = failedEngines.map((engine) => engine.error || `${engine.label} unavailable`).join("; ");
    return NextResponse.json({ configured: true, accounts: [], engines, uiUrl, oauthConfigured, error }, { headers });
  }

  const partialError = failedEngines.length
    ? failedEngines.map((engine) => `${engine.label}: ${engine.error || "unavailable"}`).join("; ")
    : undefined;

  try {
    await syncSocialAccounts(liveAccounts);
    const records = await listSocialAccounts();
    const decorated: SocialAccount[] = liveAccounts.map((account) => {
      const record = records.get(account.id);
      return {
        ...account,
        assignedUsers: record?.assignedUsers ?? [],
        accountGroupId: record?.accountGroupId ?? null,
        routingEnabled: record?.routingEnabled ?? true
      };
    });
    const accounts = auth.user.role === "admin"
      ? decorated
      : decorated.filter((account) => account.routingEnabled !== false && isAccountAssignedTo(account, auth.user.id));
    return NextResponse.json({
      configured: true,
      accounts,
      engines,
      uiUrl,
      oauthConfigured,
      ...(partialError ? { partialError } : {})
    }, { headers });
  } catch (error) {
    // Fail closed: without ownership data no member may see any channel, administrators included.
    console.error("[social/channels] ownership sync failed", error);
    return NextResponse.json({ configured: true, accounts: [], engines, uiUrl, oauthConfigured }, { headers });
  }
}
