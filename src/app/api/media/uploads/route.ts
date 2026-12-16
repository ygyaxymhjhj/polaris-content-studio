import { after, NextRequest, NextResponse } from "next/server";
import { currentUser, unauthorized } from "@/lib/auth";
import { databaseConfigured } from "@/lib/project-db";
import { isSameOrigin } from "@/lib/same-origin";
import { listConfiguredEngines } from "@/lib/publishing-engines/registry";
import { ENGINE_ID_PATTERN } from "@/lib/publishing-engines/types";
import { isVideoMediaId, type VideoAttachment } from "@/lib/video-types";
import { VideoUploadRequestConflictError } from "@/lib/video-uploads";
import {
  completeVideoProcessingInput, createVideoProcessingInput, getVideoProcessingRequest,
  registerVideoProcessingJob, removeVideoProcessingInput
} from "@/lib/video-processing";
import { wakeVideoProcessingWorker } from "@/lib/video-processing-scheduler";
import {
  acquireVideoUploadSlot, readVideoContentLength, readVideoFilename, streamVideoUpload, VideoUploadError
} from "@/lib/video-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

const json = (data: unknown, status: number) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const failure = (error: string, code: string, status: number) => json({ error, code }, status);

function success(video: VideoAttachment, status: number) {
  // Explicit projection: never expose an owner, checksum, upstream URL or Postiz media ID.
  return json({ video: {
    id: video.id, name: video.name, bytes: video.bytes, width: video.width, height: video.height,
    durationSeconds: video.durationSeconds
  } }, status);
}

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) return failure("Same-origin request required.", "FORBIDDEN", 403);

  let releaseSlot: (() => void) | undefined;
  let inputId: string | undefined;
  let registrationStarted = false;
  try {
    const auth = await currentUser();
    if (!auth) return unauthorized();
    if (!databaseConfigured()) return failure("Video storage is unavailable. Ask an administrator to configure storage.", "STORAGE_UNAVAILABLE", 503);
    const configuredIds = new Set(listConfiguredEngines().map(engine => engine.id));
    if (!configuredIds.size) {
      return failure("Video uploads are unavailable. Ask an administrator to configure a publishing engine.", "POSTIZ_UNAVAILABLE", 503);
    }
    const contentType = request.headers.get("content-type")?.trim().toLowerCase();
    if (contentType !== "video/mp4" && contentType !== "video/quicktime") {
      return failure("Upload the original MP4 or MOV file bytes, not a multipart form.", "INVALID_CONTENT_TYPE", 415);
    }
    const requestIdHeader = request.headers.get("x-upload-request-id");
    if (!isVideoMediaId(requestIdHeader)) return failure("A valid upload request ID is required.", "INVALID_REQUEST_ID", 400);
    const requestId = requestIdHeader.toLowerCase();
    const name = readVideoFilename(request.headers.get("x-file-name"));
    const expectedBytes = readVideoContentLength(request.headers.get("content-length"));
    const rawTargets = request.headers.get("x-target-engine-ids");
    const targetEngineIds = [...new Set(rawTargets?.split(",").map(id => id.trim().toLowerCase()))];
    if (targetEngineIds.length > 10 || targetEngineIds.some(id => !ENGINE_ID_PATTERN.test(id) || !configuredIds.has(id))) {
      return failure("Choose up to 10 configured publishing engines.", "INVALID_TARGET_ENGINES", 400);
    }
    releaseSlot = acquireVideoUploadSlot(auth.user.id);

    // Preflight also fails closed on a missing migration, before receiving or uploading a large file.
    const existing = await getVideoProcessingRequest(auth.user.id, requestId, request.signal);
    const input = await createVideoProcessingInput();
    inputId = input.id;
    const incomingSignal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
    const received = await streamVideoUpload(request, input.partPath, expectedBytes, incomingSignal);
    if (existing.receipt && existing.job?.state !== "cancelled") {
      if (existing.receipt.checksum !== received.checksum) throw new VideoUploadRequestConflictError();
      return success(existing.receipt, 200);
    }
    await completeVideoProcessingInput(input.id);
    request.signal.throwIfAborted();
    registrationStarted = true;
    const registered = await registerVideoProcessingJob({ id: input.id,
      ownerUserId: auth.user.id, requestId, checksum: received.checksum, name, bytes: received.bytes,
      targetEngineIds
    }, request.signal);
    if ("video" in registered) return success(registered.video, 200);
    // This callback only wakes the durable worker; receiving the request never awaits media processing.
    try { after(wakeVideoProcessingWorker); } catch {
      console.warn("[video-processing] Immediate wakeup unavailable; the scheduler will resume the job.");
    }
    return json(registered, 202);
  } catch (error) {
    if (error instanceof VideoUploadError) return failure(error.message, error.code, error.status);
    if (error instanceof VideoUploadRequestConflictError) return failure(error.message, "REQUEST_ID_CONFLICT", 409);
    if (request.signal.aborted) return failure("Video upload was cancelled.", "UPLOAD_CANCELLED", 499);
    console.error("[video-upload] video storage was unavailable; verify the migration and SELECT/INSERT permissions");
    return failure("Video storage is unavailable. Ask an administrator to check the video migration, then try again.", "STORAGE_UNAVAILABLE", 503);
  } finally {
    try {
      // register owns the uncertain-commit boundary; never unconditionally remove its persistent source.
      if (inputId && !registrationStarted) await removeVideoProcessingInput(inputId);
    } finally {
      releaseSlot?.();
    }
  }
}
