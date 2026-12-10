import { type Hash, createHash, randomUUID } from "node:crypto";
import { createReadStream, rmSync } from "node:fs";
import { type FileHandle, copyFile, mkdir, open, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { sizeProblem } from "../shared/attachments.js";

/**
 * Where attachment files live under the attachments folder (`root`):
 *
 * - `<root>/<item id>/<attachment id>-<safe name>`: one folder per item, by its internal id, so a
 *   move or key rename leaves the files in place.
 * - `<root>/.staging/`: uploads and agent copies in progress. Inside the same folder, so the final
 *   move is a rename on one file system.
 */
const STAGING = ".staging";

export const stagingDir = (root: string) => join(root, STAGING);
export const itemDir = (root: string, itemId: number) => join(root, String(itemId));

/** The stored file of an attachment. Changing this rule would lose the files stored under the old one. */
export const attachmentPath = (root: string, itemId: number, attachment: { id: number; name: string }) =>
  join(itemDir(root, itemId), `${attachment.id}-${safeName(attachment.name)}`);

/** A file name safe on any file system: letters, digits, `.`, `_` and `-`, no leading dot, the end kept. */
export function safeName(name: string): string {
  const cleaned = basename(name.replace(/\\/g, "/"))
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(-120);
  return cleaned || "file";
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/** The type of a file an agent attaches, from its extension. */
export const mimeOf = (name: string) => MIME_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

/** A complete file in the staging folder, ready to be moved to its item. */
export interface StagedFile {
  path: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Copies a local file into the staging folder, for `task_attach`. Refuses what is not a regular file
 * (a symlink to one is followed) and files over the limit.
 */
export async function stageCopy(root: string, source: string, name: string): Promise<StagedFile> {
  const info = await stat(source).catch(() => null);
  if (!info) throw new Error(`${source} does not exist.`);
  if (!info.isFile()) throw new Error(`${source} is not a file.`);
  const problem = sizeProblem(name, info.size);
  if (problem) throw new Error(problem);
  const dir = stagingDir(root);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${randomUUID()}.part`);
  try {
    await copyFile(source, path);
    // The copy is what gets attached; size and hash come from it, in case the source changed meanwhile.
    const size = (await stat(path)).size;
    const grown = sizeProblem(name, size);
    if (grown) throw new Error(grown);
    return { path, name, mime: mimeOf(name), size, sha256: await hashFile(path) };
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  }
}

interface Session {
  taskId: number;
  name: string;
  mime: string;
  /** Bytes announced at the start; the upload must deliver exactly these. */
  size: number;
  path: string;
  file: FileHandle;
  hash: Hash;
  received: number;
  next: number;
  touched: number;
}

/** An upload no chunk reached for this long is dropped when the next one starts. */
const IDLE_MS = 10 * 60 * 1000;

/**
 * Uploads from the apps in progress: begin opens a staging file, each chunk appends to it in order
 * and updates its sha256, finish closes it and hands it over for attaching. Lives in memory: a
 * plugin reload drops uploads in flight, and `clearLeftovers` removes their files at the next start.
 */
export class Uploads {
  private readonly sessions = new Map<string, Session>();
  private readonly root: string;

  /** `root` is the attachments folder. */
  constructor(root: string) {
    this.root = root;
  }

  /** Deletes the staging folder; call before any upload or copy starts. */
  clearLeftovers(): void {
    rmSync(stagingDir(this.root), { recursive: true, force: true });
  }

  async begin(input: { taskId: number; name: string; mime: string; size: number }): Promise<string> {
    const problem = sizeProblem(input.name, input.size);
    if (problem) throw new Error(problem);
    const now = Date.now();
    for (const [id, session] of this.sessions) if (now - session.touched > IDLE_MS) await this.abort(id);
    const dir = stagingDir(this.root);
    await mkdir(dir, { recursive: true });
    const uploadId = randomUUID();
    const path = join(dir, `${uploadId}.part`);
    const file = await open(path, "wx");
    this.sessions.set(uploadId, {
      ...input,
      mime: input.mime || "application/octet-stream",
      path,
      file,
      hash: createHash("sha256"),
      received: 0,
      next: 0,
      touched: now,
    });
    return uploadId;
  }

  /** Appends chunk `seq` (base64); returns the bytes received so far. */
  async chunk(uploadId: string, seq: number, data: string): Promise<number> {
    const session = this.session(uploadId);
    if (seq !== session.next) {
      await this.abort(uploadId);
      throw new Error(`Upload of ${session.name}: chunk ${seq} arrived, ${session.next} was expected; start again.`);
    }
    const bytes = Buffer.from(data, "base64");
    if (session.received + bytes.length > session.size) {
      await this.abort(uploadId);
      throw new Error(`Upload of ${session.name} sent more than the ${session.size} bytes it announced.`);
    }
    await session.file.write(bytes);
    session.hash.update(bytes);
    session.received += bytes.length;
    session.next += 1;
    session.touched = Date.now();
    return session.received;
  }

  /** Closes the file; the caller attaches it, which moves or deletes it. */
  async finish(uploadId: string): Promise<{ taskId: number; staged: StagedFile }> {
    const session = this.session(uploadId);
    this.sessions.delete(uploadId);
    await session.file.close();
    if (session.received !== session.size) {
      await rm(session.path, { force: true });
      throw new Error(`Upload of ${session.name} ended after ${session.received} of ${session.size} bytes; start again.`);
    }
    const { taskId, path, name, mime, size } = session;
    return { taskId, staged: { path, name, mime, size, sha256: session.hash.digest("hex") } };
  }

  async abort(uploadId: string): Promise<void> {
    const session = this.sessions.get(uploadId);
    if (!session) return;
    this.sessions.delete(uploadId);
    await session.file.close().catch(() => undefined);
    await rm(session.path, { force: true });
  }

  /** Drops every upload in progress, for a plugin reload. */
  close(): void {
    for (const session of this.sessions.values()) {
      void session.file.close().catch(() => undefined);
      rmSync(session.path, { force: true });
    }
    this.sessions.clear();
  }

  private session(uploadId: string): Session {
    const session = this.sessions.get(uploadId);
    if (!session) throw new Error("This upload is unknown or was dropped (plugin reload or 10 minutes idle); start it again.");
    return session;
  }
}
