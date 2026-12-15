import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { currentUser, unauthorized } from "@/lib/auth";
import { createPostizAuthorizationUrl, fetchPostizIntegrations, PostizConnectionError } from "@/lib/postiz";
import { getPublishingEngine, listConfiguredEngines } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, ENGINE_ID_PATTERN, PublishingEngineError } from "@/lib/publishing-engines/types";
import { completeConnectAttempt, createConnectAttempt, getConnectAttemptEngine } from "@/lib/social-accounts";
import { isSameOrigin } from "@/lib/same-origin";
import type { SocialAccount, SocialPlatform } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const stateCookie = "polaris-postiz-connect";
const returnViewSchema = z.enum(["workspace", "facts", "assets", "export", "accounts", "settings"]);
const connectSchema = z.object({
  provider: z.enum(["facebook", "threads", "linkedin", "x", "instagram", "tiktok", "youtube"]),
  engineId: z.string().regex(ENGINE_ID_PATTERN).optional(),
  returnView: returnViewSchema.optional()
}).strict();
const hashState = (userId: string, state: string) => createHash("sha256").update(`${userId}:${state}`).digest("hex");
const cookieOptions = (secure: boolean) => ({
  httpOnly: true, sameSite: "lax" as const, secure,
  path: "/api/social/connect", maxAge: 600
});
const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });

type ConnectionOutcome = "returned" | "invalid" | "unauthenticated" | "error" | "unconfirmed" | "conflict";

function completionResponse(request: NextRequest, outcome: ConnectionOutcome, returnView = "accounts", state = "") {
  const parsedView = returnViewSchema.safeParse(returnView);
  const parameters = new URLSearchParams({ connection: outcome, view: parsedView.success ? parsedView.data : "accounts" });
  const retryable = outcome === "error" || outcome === "unconfirmed";
  if (retryable) parameters.set("retry", `/api/social/connect?state=${state}`);
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      Location: `/social/connect/complete?${parameters.toString()}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    }
  });
  if (!retryable) {
    const secure = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
    response.cookies.set(stateCookie, "", { ...cookieOptions(secure), maxAge: 0 });
  }
  return response;
}

async function fetchEngineChannelsForConnect(engineId: string): Promise<{ configured: boolean; accounts: SocialAccount[]; error?: string }> {
  if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
    return fetchPostizIntegrations();
  }
  const adapter = getPublishingEngine(engineId);
  if (!adapter) return { configured: false, accounts: [] };
  const result = await adapter.listChannels();
  const accounts: SocialAccount[] = result.accounts.map((channel) => ({
    id: channel.externalId,
    externalAccountId: channel.externalId,
    engineId: adapter.id,
    engineType: adapter.type,
    name: channel.name,
    identifier: channel.rawProvider,
    ...(channel.platform ? { platform: channel.platform } : {}),
    handle: channel.handle ?? null,
    nativeAccountId: channel.nativeAccountId ?? null,
    picture: channel.picture,
    disabled: channel.disabled
  }));
  return { configured: true, accounts, ...(result.error ? { error: result.error } : {}) };
}

async function createEngineAuthUrl(
  engineId: string,
  provider: SocialPlatform | "linkedin-page",
  redirectUrl: string
): Promise<string> {
  if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
    return createPostizAuthorizationUrl(provider, redirectUrl);
  }
  const adapter = getPublishingEngine(engineId);
  if (!adapter) {
    throw new PublishingEngineError("The selected publishing engine is not configured.", 503);
  }
  if (!adapter.capabilities.supportsDirectOAuth || !adapter.createAuthorizationUrl) {
    throw new PublishingEngineError(
      "This publishing engine does not support direct authorisation. Connect accounts in its console and refresh.",
      400
    );
  }
  return adapter.createAuthorizationUrl(provider, redirectUrl);
}

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) {
    return json({ error: "Same-origin request required." }, 403);
  }
  // Only the Origin already accepted by the CSRF guard may determine the browser callback URL.
  const browserOrigin = new URL(request.headers.get("origin")!);
  if (!["http:", "https:"].includes(browserOrigin.protocol)) {
    return json({ error: "Same-origin HTTP request required." }, 403);
  }
  const auth = await currentUser();
  if (!auth) return unauthorized();

  const body = connectSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: "Select a supported platform." }, 400);

  const requestedEngineId = body.data.engineId
    ?? (listConfiguredEngines().find((engine) => engine.capabilities.supportsDirectOAuth)?.id || DEFAULT_POSTIZ_ENGINE_ID);

  if (requestedEngineId !== DEFAULT_POSTIZ_ENGINE_ID) {
    const adapter = getPublishingEngine(requestedEngineId);
    if (!adapter) return json({ error: "The selected publishing engine is not configured." }, 503);
    if (!adapter.capabilities.supportsDirectOAuth) {
      return json({ error: "This publishing engine does not support direct authorisation. Connect accounts in its console and refresh." }, 400);
    }
  }

  const state = randomBytes(32).toString("hex");
  const stateHash = hashState(auth.user.id, state);
  const redirectUrl = new URL("/api/social/connect", browserOrigin.origin);
  redirectUrl.searchParams.set("state", state);

  const returnView = body.data.returnView ?? "workspace";
  const provider = body.data.provider === "linkedin" ? "linkedin-page" : body.data.provider;

  let snapshotIds: string[];
  try {
    const current = await fetchEngineChannelsForConnect(requestedEngineId);
    if (!current.configured) return json({ error: "Postiz is not configured." }, 503);
    if (current.error) return json({ error: "Could not read accounts before authorisation. Please try again." }, 502);
    snapshotIds = current.accounts.map((account) => account.externalAccountId || account.id);
  } catch {
    return json({ error: "Could not read accounts before authorisation. Please try again." }, 502);
  }
  try {
    await createConnectAttempt({ stateHash, userId: auth.user.id, engineId: requestedEngineId, provider, snapshotIds, returnView });
  } catch {
    return json({ error: "Could not save this connection attempt. Please try again." }, 503);
  }

  try {
    const url = await createEngineAuthUrl(requestedEngineId, provider, redirectUrl.href);
    const response = json({ url });
    response.cookies.set(stateCookie, stateHash, cookieOptions(browserOrigin.protocol === "https:"));
    return response;
  } catch (error) {
    if (error instanceof PostizConnectionError || error instanceof PublishingEngineError) {
      return json({ error: error.message }, error.status);
    }
    return json({ error: "Could not reach Postiz to start authorisation. Please try again." }, 502);
  }
}

export async function GET(request: NextRequest) {
  const rawState = request.nextUrl.searchParams.get("state") || "";
  // Postiz appends its own "?added=..." to our return URL, which can pollute the state value
  // ("abc?added=x"); the random hex part before the first extra "?" is still intact.
  const state = /^[a-f0-9]{64}$/.test(rawState) ? rawState : rawState.split("?")[0];
  let auth: Awaited<ReturnType<typeof currentUser>>;
  try {
    auth = await currentUser();
  } catch {
    return completionResponse(request, "error", "accounts", /^[a-f0-9]{64}$/.test(state) ? state : "");
  }
  if (!auth) return completionResponse(request, "unauthenticated");
  const expectedState = request.cookies.get(stateCookie)?.value || "";
  const validState = Boolean(auth && /^[a-f0-9]{64}$/.test(state) && /^[a-f0-9]{64}$/.test(expectedState)
    && timingSafeEqual(Buffer.from(hashState(auth.user.id, state), "hex"), Buffer.from(expectedState, "hex")));

  if (!validState) return completionResponse(request, "invalid");
  try {
    const engineId = await getConnectAttemptEngine(expectedState);
    // Finish upstream network I/O before starting the short, row-locked ownership transaction.
    const current = await fetchEngineChannelsForConnect(engineId);
    if (!current.configured || current.error) return completionResponse(request, "error", "accounts", state);
    const result = await completeConnectAttempt(expectedState, auth.user.id, current.accounts);
    return completionResponse(request, result.outcome, result.returnView, state);
  } catch {
    // A transient failure leaves both the attempt and the browser cookie available for a retry.
    return completionResponse(request, "error", "accounts", state);
  }
}
