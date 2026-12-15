import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { currentUser, findUserById, unauthorized } from "@/lib/auth";
import { getSocialAccount, isAccountAssignedTo, linkAccountGroup, replaceAccountAssignments, updateAccountRouting } from "@/lib/social-accounts";
import { isSameOrigin } from "@/lib/same-origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const forbidden = () => json({ error: "Only administrators can assign social accounts.", code: "FORBIDDEN" }, 403);
const integrationIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const userIdPattern = /^[a-f0-9-]{36}$/i;
const updateSchema = z.object({ peerIntegrationId: z.string().regex(integrationIdPattern) }).strict().or(z.object({
  userIds: z.array(z.string().regex(userIdPattern)).max(100).optional(),
  routingEnabled: z.boolean().optional(),
  accountGroupId: z.string().regex(userIdPattern).nullable().optional()
}).strict().refine(
  (value) => value.userIds !== undefined || value.routingEnabled !== undefined || value.accountGroupId !== undefined,
  { message: "Provide at least one account setting to update." }
));

/**
 * Administrator account controls: replaces member assignments and/or updates multi-engine routing
 * (active vs backup route) and duplicate-account grouping. Members can never call this endpoint.
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ integrationId: string }> }) {
  if (!isSameOrigin(request)) return json({ error: "Same-origin request required" }, 403);
  const auth = await currentUser();
  if (!auth) return unauthorized();
  if (auth.user.role !== "admin") return forbidden();

  const { integrationId } = await context.params;
  if (!integrationIdPattern.test(integrationId)) return json({ error: "Invalid account identifier." }, 400);

  let body: z.infer<typeof updateSchema>;
  try {
    body = updateSchema.parse(await request.json());
  } catch {
    return json({ error: "Provide valid account assignment or routing settings." }, 400);
  }

  if ("peerIntegrationId" in body) {
    return await linkAccountGroup(integrationId, body.peerIntegrationId)
      ? json({ ok: true, integrationId })
      : json({ error: "Could not update account grouping. Refresh the account list and retry." }, 409);
  }

  const account = await getSocialAccount(integrationId);
  if (!account) {
    return json({ error: "This account is not in the local registry yet. Refresh the account list and retry." }, 404);
  }

  let userIds: string[] | undefined;
  if (body.userIds !== undefined) {
    userIds = [...new Set(body.userIds)];
    for (const userId of userIds) {
      const member = await findUserById(userId);
      if (!member) return json({ error: "That member does not exist." }, 400);
      // Existing disabled assignees stay removable; only new disabled assignments are refused.
      if (member.disabled && !isAccountAssignedTo(account, userId)) {
        return json({ error: "That member is disabled and cannot be assigned accounts." }, 400);
      }
    }
    if (!await replaceAccountAssignments(integrationId, userIds, auth.user.id)) {
      return json({ error: "This account is not in the local registry yet. Refresh the account list and retry." }, 404);
    }
  }

  if (body.routingEnabled !== undefined || body.accountGroupId !== undefined) {
    const updated = await updateAccountRouting(integrationId, {
      routingEnabled: body.routingEnabled,
      accountGroupId: body.accountGroupId
    });
    if (!updated) {
      return json({ error: "This account is not in the local registry yet. Refresh the account list and retry." }, 404);
    }
  }

  return json({
    ok: true,
    integrationId,
    ...(userIds !== undefined ? { userIds } : {}),
    ...(body.routingEnabled !== undefined ? { routingEnabled: body.routingEnabled } : {}),
    ...(body.accountGroupId !== undefined ? { accountGroupId: body.accountGroupId } : {})
  });
}
