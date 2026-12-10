import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { attachmentSchema } from "./tasks.js";

/** The largest file an item takes, after the app shrinks images. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/**
 * Raw bytes per upload chunk: 2 MB as base64. The app's frame drops a message over 4 MB without an
 * error, so a chunk stays well below that.
 */
export const UPLOAD_CHUNK_BYTES = 1536 * 1024;
/** The longest a stored preview may be, as a data URL. */
export const MAX_THUMBNAIL_CHARS = 256 * 1024;

/** `512 KB`, `3.4 MB`. */
export function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Why a file of this size cannot be attached; null when it can. */
export function sizeProblem(name: string, bytes: number): string | null {
  if (bytes <= MAX_ATTACHMENT_BYTES) return null;
  return `${name} is ${sizeText(bytes)}; an attachment may be at most ${sizeText(MAX_ATTACHMENT_BYTES)}.`;
}

const id = z.number().int().positive();
const uploadId = z.string().uuid();

/** Starts an upload to an item; the daemon opens a temporary file. Fails for a file over the limit. */
export const uploadBeginRpc = defineRpc({
  name: "taskbook.attachment.begin",
  input: z.object({ taskId: id, name: z.string().min(1).max(255), mime: z.string().max(255), size: z.number().int().nonnegative() }),
  output: z.object({ uploadId }),
});

/** Appends one chunk, base64, in order from `seq` 0. */
export const uploadChunkRpc = defineRpc({
  name: "taskbook.attachment.chunk",
  input: z.object({ uploadId, seq: z.number().int().nonnegative(), data: z.string() }),
  output: z.object({ received: z.number().int() }),
});

/** Moves the finished file to its item, with an optional preview (`data:image/…;base64,…`). */
export const uploadFinishRpc = defineRpc({
  name: "taskbook.attachment.finish",
  input: z.object({
    uploadId,
    thumbnail: z
      .string()
      .max(MAX_THUMBNAIL_CHARS)
      .regex(/^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/)
      .nullable(),
  }),
  output: attachmentSchema,
});

/** Drops an upload that failed or was left, with its temporary file. */
export const uploadAbortRpc = defineRpc({
  name: "taskbook.attachment.abort",
  input: z.object({ uploadId }),
  output: z.object({}),
});

/** Removes an attachment from its item and deletes the file. */
export const removeAttachmentRpc = defineRpc({
  name: "taskbook.attachment.remove",
  input: z.object({ taskId: id, attachmentId: id }),
  output: z.object({}),
});

/** An image attachment's preview as a data URL; null when it has none and the file is too large to show. */
export const thumbnailRpc = defineRpc({
  name: "taskbook.attachment.thumbnail",
  input: z.object({ attachmentId: id }),
  output: z.object({ url: z.string().nullable() }),
});

/**
 * Raw bytes per chunk of `readAttachmentRpc`: the upload chunk size, a multiple of 3, so the chunks'
 * base64 strings join into the base64 of the whole file.
 *
 * @alias
 */
export const DOWNLOAD_CHUNK_BYTES = UPLOAD_CHUNK_BYTES;

/**
 * One chunk of an image attachment's file, base64, from byte `offset`, for the image viewer. Reads
 * images only: other files stay with the daemon.
 */
export const readAttachmentRpc = defineRpc({
  name: "taskbook.attachment.read",
  input: z.object({ attachmentId: id, offset: z.number().int().nonnegative() }),
  output: z.object({ data: z.string(), size: z.number().int().nonnegative(), mime: z.string() }),
});
