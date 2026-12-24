/**
 * Web: the images one cloud message takes, checked when an image is attached and again before anything is sent.
 * The same limits as the desktop's (`crates/core/src/cloud/images.rs:12-13`) and the cloud's (`MAX_PROMPT_IMAGES`
 * and `MAX_IMAGE_BYTES`, `packages/protocol/src/index.ts:5-6` in steebchen/phantom).
 */
export const MAX_CLOUD_IMAGES = 8;
/** All images of a message together, as files, not as base64. */
export const MAX_CLOUD_IMAGE_BYTES = 1_048_576;
/** In one task, over all its messages. */
export const MAX_TASK_IMAGES = 32;

const TOO_LARGE = "Images can be 1 MB together in one message, so this one wasn't attached. Attach a smaller one.";
const TOO_MANY = "A message can have at most 8 images, so this one wasn't attached.";
export const NO_IMAGE = "This file isn't a PNG, JPEG, GIF or WebP image, so it wasn't attached.";
/** About a message that has too much in it already. */
export const NO_ROOM = "Images can be 1 MB together in one message. Remove images until they fit.";
export const OVER_COUNT = "A message can have at most 8 images. Remove images until they fit.";
export const TASK_FULL = "This task can take at most 32 images. Start a new task to send more.";

/** How the files start (as `image_magic` in images.rs). `HEAD` bytes are enough to see it. */
export const HEAD = 12;
const STARTS: Record<string, RegExp> = {
  "image/png": /^\x89PNG\r\n\x1a\n/,
  "image/jpeg": /^\xff\xd8\xff/,
  "image/gif": /^GIF8[79]a/,
  "image/webp": /^RIFF[^]{4}WEBP/,
};
/** Whether a file that starts like this is an image of the type it says. */
export const isImage = (type: string, head: Uint8Array) => Object.hasOwn(STARTS, type) && STARTS[type].test(String.fromCharCode(...head.subarray(0, HEAD)));

/** The size of the file in this base64. */
export const base64Bytes = (data: string) => (data.length / 4) * 3 - (/=*$/.exec(data)?.[0].length ?? 0);

/** An image in this tab. Its path says how large it is, so that what is in a composer can be added up. */
export const webImagePath = (id: string, bytes: number) => `web-attachment://${id}/${bytes}`;
const bytesOf = (path: string) => Number(/^web-attachment:\/\/.+\/(\d+)$/.exec(path)?.[1] ?? 0);

/** Why this file can't be attached beside these images, or null. */
export async function whyNotAttached(file: Blob, beside: string[]): Promise<string | null> {
  if (!isImage(file.type, new Uint8Array(await file.slice(0, HEAD).arrayBuffer()))) return NO_IMAGE;
  if (beside.length >= MAX_CLOUD_IMAGES) return TOO_MANY;
  return beside.reduce((sum, path) => sum + bytesOf(path), file.size) > MAX_CLOUD_IMAGE_BYTES ? TOO_LARGE : null;
}

/** The images that don't fit beside the ones before them, and why: a message that was put back can have some. */
export function imagesOver(images: string[]): { over: string[]; reason: string | null } {
  const over: string[] = [];
  let [count, bytes, reason]: [number, number, string | null] = [0, 0, null];
  for (const path of images) {
    const size = bytesOf(path);
    if (count < MAX_CLOUD_IMAGES && bytes + size <= MAX_CLOUD_IMAGE_BYTES) {
      count++;
      bytes += size;
      continue;
    }
    over.push(path);
    reason ??= count < MAX_CLOUD_IMAGES ? NO_ROOM : OVER_COUNT;
  }
  return { over, reason };
}
