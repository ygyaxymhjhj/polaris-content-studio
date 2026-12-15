import { NextRequest, NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2";
import { currentUser, unauthorized } from "@/lib/auth";
import { fetchPostizPostStatus } from "@/lib/postiz";
import { database, databaseConfigured } from "@/lib/project-db";
import { getPublishingEngine } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, ENGINE_ID_PATTERN } from "@/lib/publishing-engines/types";

/** Scope ambiguous external post IDs with ?engineId=... or leave their status unknown. */
export async function GET(req: NextRequest) {
  const auth = await currentUser();
  if (!auth) return unauthorized();

  const { searchParams } = new URL(req.url);
  const requestedEngine = searchParams.get("engineId");
  if (requestedEngine !== null && !ENGINE_ID_PATTERN.test(requestedEngine)) {
    return NextResponse.json({ error: "Invalid engineId" }, { status: 400 });
  }
  const rawIds = searchParams.get("postIds");
  if (!rawIds) return NextResponse.json({ error: "postIds parameter is required" }, { status: 400 });
  const postIds = [...new Set(rawIds.split(",").map(id => id.trim()).filter(Boolean))].slice(0, 100);
  const statuses: Record<string, string | null> = Object.fromEntries(postIds.map(id => [id, null]));
  if (!postIds.length || !databaseConfigured()) return NextResponse.json({ statuses });

  const enginesByPost = new Map(postIds.map(id => [id, new Set<string>()]));
  const admin = auth.user.role === "admin";
  try {
    const [rows] = await database().execute<RowDataPacket[]>(
      `SELECT postiz_post_id AS external_id, engine_id
         FROM social_publishes WHERE postiz_post_id IN (${postIds.map(() => "?").join(",")})
         ${admin ? "" : "AND published_by=?"}`,
      admin ? postIds : [...postIds, auth.user.id]
    );
    for (const row of rows) {
      if (row.engine_id && (!requestedEngine || requestedEngine === row.engine_id)) {
        enginesByPost.get(String(row.external_id))?.add(row.engine_id);
      }
    }
  } catch {
    return NextResponse.json({ statuses });
  }

  const grouped = new Map<string, string[]>();
  for (const [postId, engines] of enginesByPost) {
    if (engines.size !== 1) continue;
    const [engineId] = engines;
    const ids = grouped.get(engineId) ?? [];
    ids.push(postId);
    grouped.set(engineId, ids);
  }
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  for (const [engineId, ids] of grouped) {
    try {
      if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
        const results = await fetchPostizPostStatus(ids);
        for (const id of ids) statuses[id] = results.get(id) ?? null;
      } else {
        const results = await getPublishingEngine(engineId)?.fetchPostDetails(ids, { startDate, endDate });
        for (const id of ids) statuses[id] = results?.details.get(id)?.state ?? null;
      }
    } catch {
      // Keep null for this engine while returning results for healthy engines.
    }
  }
  return NextResponse.json({ statuses });
}
