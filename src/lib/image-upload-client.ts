import { createClientId } from "./client-id";
import { prepareUploadedImage, type PreparedImage } from "./image-upload";
import { isImageMediaId, type ImageAttachment } from "./image-types";

const pendingFiles = new WeakMap<File, { requests: Map<string, string>; prepared?: PreparedImage }>();

function imageRequestId(requests: Map<string, string>, engineIds?: string[], source?: string) {
  const key = JSON.stringify([source, ...[...new Set(engineIds)].sort()]);
  const id = requests.get(key) ?? createClientId();
  requests.set(key, id);
  return id;
}
const legacyFiles = new Map<string, File>();
const legacyRequests = new Map<string, string>();

async function sendImage(body: object, signal: AbortSignal): Promise<ImageAttachment> {
  const response = await fetch("/api/media/images", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "Could not upload this image. Please try again.");
  const image = result?.image;
  if (!image || !isImageMediaId(image.id) || typeof image.name !== "string"
    || ![image.bytes, image.width, image.height].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("The image upload returned an invalid response. Please try again.");
  }
  return { id: image.id, name: image.name, bytes: image.bytes, width: image.width, height: image.height };
}

export async function uploadImage(file: File, signal: AbortSignal, engineIds?: string[]): Promise<ImageAttachment> {
  let pending = pendingFiles.get(file);
  if (!pending) { pending = { requests: new Map() }; pendingFiles.set(file, pending); }
  pending.prepared ??= await prepareUploadedImage(file);
  signal.throwIfAborted();
  const normalizedEngineIds = engineIds?.filter(Boolean);
  return sendImage({
    requestId: imageRequestId(pending.requests, normalizedEngineIds),
    dataUrl: pending.prepared.dataUrl,
    name: pending.prepared.name,
    ...(normalizedEngineIds?.length ? { engineIds: [...new Set(normalizedEngineIds)] } : {})
  }, signal);
}

export async function importLegacyImage(imageUrl: string, signal: AbortSignal, engineIds?: string[]): Promise<ImageAttachment> {
  const normalizedEngineIds = engineIds?.filter(Boolean);
  const url = new URL(imageUrl, window.location.origin);
  if (url.protocol !== "data:" && url.origin !== window.location.origin) {
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("The original image URL is invalid.");
    const requestId = imageRequestId(legacyRequests, normalizedEngineIds, url.href);
    return sendImage({
      requestId,
      sourceUrl: url.href,
      name: "original-image",
      ...(normalizedEngineIds?.length ? { engineIds: [...new Set(normalizedEngineIds)] } : {})
    }, signal);
  }
  if (url.protocol !== "data:" && !/^\/api\/posts\/[a-f0-9-]{36}\/image$/.test(url.pathname)) {
    throw new Error("The original image URL is invalid.");
  }
  let file = legacyFiles.get(imageUrl);
  if (!file) {
    const response = await fetch(url.href, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Could not read the original image. Please try again.");
    const blob = await response.blob();
    file = new File([blob], "original-image", { type: blob.type });
    // ponytail: cache only the latest legacy conversion; a media library can own broader reuse later.
    legacyFiles.clear();
    legacyFiles.set(imageUrl, file);
  }
  return uploadImage(file, signal, normalizedEngineIds);
}
