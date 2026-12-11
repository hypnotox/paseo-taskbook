import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachmentPath, Uploads } from "../server/attachments.ts";
import type { TaskStore } from "../server/store.ts";
import { DOWNLOAD_CHUNK_BYTES, MAX_ATTACHMENT_BYTES, UPLOAD_CHUNK_BYTES } from "../shared/attachments.ts";
import { USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const staging = () => join(temp.files.attachments, ".staging");
const stagingFiles = () => (existsSync(staging()) ? readdirSync(staging()) : []);

/** Uploads `bytes` in chunks as the app does and attaches them. */
async function upload(store: TaskStore, uploads: Uploads, taskId: number, name: string, bytes: Buffer, mime = "application/octet-stream") {
  const uploadId = await uploads.begin({ taskId, name, mime, size: bytes.length });
  for (let seq = 0; seq * UPLOAD_CHUNK_BYTES < bytes.length; seq++) {
    const chunk = bytes.subarray(seq * UPLOAD_CHUNK_BYTES, (seq + 1) * UPLOAD_CHUNK_BYTES);
    await uploads.chunk(uploadId, seq, chunk.toString("base64"));
  }
  const { staged } = await uploads.finish(uploadId);
  return store.attach(taskId, staged, null, USER);
}

describe("stored file names", () => {
  it("stay inside the item's folder and on any file system", () => {
    const at = (name: string) => attachmentPath("/root", 7, { id: 3, name });
    expect(at("shot.png")).toBe("/root/7/3-shot.png");
    expect(at("..\\..\\évil name?.png")).toBe("/root/7/3-_vil_name_.png");
    expect(at("...")).toBe("/root/7/3-file");
    expect(at("/etc/passwd")).toBe("/root/7/3-passwd");
    expect(at(`${"a".repeat(200)}.txt`)).toBe(`/root/7/3-${"a".repeat(116)}.txt`);
  });
});

describe("uploads", () => {
  it("store the bytes in chunks with their hash, an event, and the item's updatedAt unchanged", async () => {
    const { store, inbox } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "with files", projectId: inbox }, USER);
    const bytes = randomBytes(UPLOAD_CHUNK_BYTES * 2 + 17);

    const attachment = await upload(store, uploads, task.id, "data.bin", bytes);
    const stored = store.attachmentPath(task.id, attachment);
    expect(stored).toBe(join(temp.files.attachments, String(task.id), `${attachment.id}-data.bin`));
    expect(readFileSync(stored).equals(bytes)).toBe(true);
    expect(attachment).toMatchObject({ name: "data.bin", size: bytes.length, sha256: sha256(bytes), addedBy: USER });
    expect((await store.history(task.id))[0]).toMatchObject({ type: "attached", changes: { attachment: { old: null } } });
    expect((await store.get(task.id))?.updatedAt).toBe(task.updatedAt);
    expect(stagingFiles()).toEqual([]);

    const empty = await upload(store, uploads, task.id, "empty.txt", Buffer.alloc(0));
    expect(readFileSync(store.attachmentPath(task.id, empty)).length).toBe(0);
  });

  it("are refused without leaving a staging file", async () => {
    const { store, inbox } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    const begin = (size: number) => uploads.begin({ taskId: task.id, name: "f.bin", mime: "", size });
    const chunk = (bytes: number) => Buffer.alloc(bytes).toString("base64");

    const outOfOrder = await begin(10);
    await expect(uploads.chunk(outOfOrder, 1, chunk(5))).rejects.toThrow(/chunk 1 arrived, 0 was expected/);
    const tooMuch = await begin(4);
    await expect(uploads.chunk(tooMuch, 0, chunk(5))).rejects.toThrow(/more than the 4 bytes/);
    const tooFew = await begin(4);
    await uploads.chunk(tooFew, 0, chunk(3));
    await expect(uploads.finish(tooFew)).rejects.toThrow(/after 3 of 4 bytes/);
    await expect(uploads.finish("00000000-0000-4000-8000-000000000000")).rejects.toThrow(/unknown or was dropped/);
    await expect(begin(MAX_ATTACHMENT_BYTES + 1)).rejects.toThrow(/at most 50.0 MB/);
    await uploads.abort(await begin(MAX_ATTACHMENT_BYTES));
    expect(stagingFiles()).toEqual([]);

    // The item is deleted while its upload runs.
    const late = await begin(1);
    await uploads.chunk(late, 0, chunk(1));
    const { staged } = await uploads.finish(late);
    await store.delete(task.id, USER);
    await expect(store.attach(task.id, staged, null, USER)).rejects.toThrow(/does not exist/);
    expect(stagingFiles()).toEqual([]);
  });

  it("leave nothing behind after a reload", async () => {
    const uploads = new Uploads(temp.files.attachments);
    await uploads.begin({ taskId: 1, name: "f", mime: "", size: 10 });
    uploads.close();
    mkdirSync(staging(), { recursive: true });
    writeFileSync(join(staging(), "left.part"), "x");
    new Uploads(temp.files.attachments).clearLeftovers();
    expect(existsSync(staging())).toBe(false);
  });
});

describe("previews and image reads", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

  it("give the stored preview, a small image's own bytes, and none for large images or other files", async () => {
    const { store, inbox } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    const small = await upload(store, uploads, task.id, "dot.png", png, "image/png");
    expect(await store.thumbnail(small.id)).toBe(`data:image/png;base64,${png.toString("base64")}`);

    const big = await upload(store, uploads, task.id, "big.png", randomBytes(UPLOAD_CHUNK_BYTES + 1), "image/png");
    expect(await store.thumbnail(big.id)).toBeNull();
    const text = await upload(store, uploads, task.id, "notes.txt", Buffer.from("hello"), "text/plain");
    expect(await store.thumbnail(text.id)).toBeNull();

    const id = await uploads.begin({ taskId: task.id, name: "shot.png", mime: "image/png", size: png.length });
    await uploads.chunk(id, 0, png.toString("base64"));
    const preview = "data:image/webp;base64,AAAA";
    const withPreview = await store.attach(task.id, (await uploads.finish(id)).staged, preview, USER);
    expect(withPreview.thumbnail).toBe(true);
    expect(await store.thumbnail(withPreview.id)).toBe(preview);
    await expect(store.thumbnail(999)).rejects.toThrow(/does not exist/);
  });

  it("read an image back in chunks that join into the whole file", async () => {
    const { store, inbox } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    for (const size of [1000, DOWNLOAD_CHUNK_BYTES * 2, DOWNLOAD_CHUNK_BYTES * 3 + 17, 0]) {
      const bytes = randomBytes(size);
      const image = await upload(store, uploads, task.id, "shot.png", bytes, "image/png");
      let data = "";
      let chunks = 0;
      do {
        const chunk = await store.imageChunk(image.id, chunks * DOWNLOAD_CHUNK_BYTES);
        expect([chunk.size, chunk.mime]).toEqual([size, "image/png"]);
        data += chunk.data;
        chunks++;
      } while (chunks * DOWNLOAD_CHUNK_BYTES < size);
      expect(Buffer.from(data, "base64").equals(bytes)).toBe(true);
      expect(chunks).toBe(Math.max(1, Math.ceil(size / DOWNLOAD_CHUNK_BYTES)));
    }
    const log = await upload(store, uploads, task.id, "run.log", Buffer.from("x"), "text/plain");
    await expect(store.imageChunk(log.id, 0)).rejects.toThrow(/is not an image/);
    await expect(store.imageChunk(999, 0)).rejects.toThrow(/does not exist/);
  });
});

describe("removing and keeping files", () => {
  it("removes a detached file with a `detached` event", async () => {
    const { store, inbox } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    await store.update(task.id, { title: "renamed" }, USER);
    const attachment = await upload(store, uploads, task.id, "a.txt", Buffer.from("a"));
    const path = store.attachmentPath(task.id, attachment);

    await expect(store.detach(task.id + 1, attachment.id, USER)).rejects.toThrow(/is not on item/);
    await store.detach(task.id, attachment.id, USER);
    expect(existsSync(path)).toBe(false);
    expect((await store.get(task.id))?.attachments).toEqual([]);
    const history = await store.history(task.id);
    expect(history.map((event) => event.type)).toEqual(["detached", "attached", "updated", "created"]);
  });

  it("keeps files through a move and a key rename, and deletes them with their item only", async () => {
    const { store, alpha, beta } = await temp.board();
    const uploads = new Uploads(temp.files.attachments);
    const task = await store.create({ title: "t", projectId: alpha }, USER);
    const other = await store.create({ title: "o", projectId: alpha }, USER);
    const attachment = await upload(store, uploads, task.id, "a.txt", Buffer.from("a"));
    const kept = await upload(store, uploads, other.id, "b.txt", Buffer.from("b"));
    const path = store.attachmentPath(task.id, attachment);

    await store.update(task.id, { projectId: beta }, USER);
    await store.setProjectKey(beta, "BX");
    expect(existsSync(path)).toBe(true);
    expect((await store.get(task.id))?.attachments.map((file) => file.id)).toEqual([attachment.id]);

    await store.delete(task.id, USER);
    expect(existsSync(join(temp.files.attachments, String(task.id)))).toBe(false);
    expect(existsSync(store.attachmentPath(other.id, kept))).toBe(true);
  });
});

describe("attaching a local file", () => {
  it("copies it and refuses folders, missing files and files over the limit", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    const source = join(temp.dir, "shot.png");
    writeFileSync(source, "png");
    const attachment = await store.attachFile(task.id, source, "shot.png", { kind: "agent", agentId: "a1", title: "A" });
    expect(attachment).toMatchObject({ mime: "image/png", size: 3, addedBy: { kind: "agent", agentId: "a1", title: "A" } });
    expect(existsSync(source)).toBe(true);

    await expect(store.attachFile(task.id, temp.dir, "dir", USER)).rejects.toThrow(/is not a file/);
    await expect(store.attachFile(task.id, join(temp.dir, "missing"), "missing", USER)).rejects.toThrow(/does not exist/);
    const huge = join(temp.dir, "huge.bin");
    writeFileSync(huge, "");
    truncateSync(huge, MAX_ATTACHMENT_BYTES + 1);
    await expect(store.attachFile(task.id, huge, "huge.bin", USER)).rejects.toThrow(/at most 50.0 MB/);
    expect(stagingFiles()).toEqual([]);
  });
});
