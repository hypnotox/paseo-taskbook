import { describe, expect, it } from "vitest";
import { loadArchived } from "../client/archived.ts";
import { ArchivedItemError, type TaskStore } from "../server/store.ts";
import { type TaskProjectId, taskProjectIdSchema } from "../shared/projects.ts";
import { ARCHIVE_MAX_LIMIT, archivedTasksRpc, describeEvent, SYSTEM, type Task, USER } from "../shared/tasks.ts";
import { session, tempStores } from "./helpers.ts";

const temp = tempStores();
const DAY = 24 * 60 * 60 * 1000;

/** When the item's latest event happened, in ms. */
async function lastEventAt(store: TaskStore, task: Task): Promise<number> {
  return Date.parse((await store.history(task.id))[0]?.at ?? "");
}

/** The time `days` after `from` (ms), plus `extra` ms. */
const after = (from: number, days: number, extra = 0) => new Date(from + days * DAY + extra);

describe("archiving", () => {
  it("takes an item exactly the set days after it reached its final status", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "finish me", projectId: inbox }, USER);
    const done = await store.update(task.id, { status: "done" }, USER);
    const since = await lastEventAt(store, done);
    // A later edit does not restart the wait.
    await store.update(task.id, { title: "finished" }, USER);

    expect(await store.archive(after(since, 14, -1), 14)).toEqual([]);
    expect(await store.archive(after(since, 30), 0)).toEqual([]);
    const archived = await store.archive(after(since, 14), 14);
    expect(archived.map((item) => item.id)).toEqual([task.id]);

    const stored = await store.get(task.id);
    expect(stored?.archivedAt).toBe(after(since, 14).toISOString());
    expect(stored?.updatedAt).toBe(archived[0]?.updatedAt);
    expect(stored?.updatedAt).not.toBe(stored?.archivedAt);
    expect((await store.history(task.id))[0]).toMatchObject({ type: "archived", actor: SYSTEM });
    expect(await store.archive(after(since, 15), 14)).toEqual([]);
  });

  it("waits from creation for an item created in a final status", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "already done", status: "done", projectId: inbox }, USER);
    const created = Date.parse(task.updatedAt);
    expect(await store.archive(after(created, 14, -1), 14)).toEqual([]);
    expect((await store.archive(after(created, 14), 14)).map((item) => item.id)).toEqual([task.id]);
  });

  it("takes cancelled tasks and processed and discarded notes, never review or open items", async () => {
    const { store, inbox } = await temp.board();
    const start = Date.now();
    const make = (title: string, kind: Task["kind"], status: Task["status"]) =>
      store.create({ title, kind, status, projectId: inbox }, USER);
    const cancelled = await make("cancelled", "task", "cancelled");
    const processed = await make("processed", "note", "processed");
    const discarded = await make("discarded", "note", "discarded");
    await make("review", "task", "review");
    await make("open", "note", "open");
    await make("epic", "epic", "in_progress");

    const archived = await store.archive(after(start, 15), 14);
    expect(archived.map((item) => item.id).sort()).toEqual([cancelled.id, processed.id, discarded.id].sort());
  });

  it("keeps archived items off the snapshot, while get, resolve and list still have them", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "old", status: "done", projectId: inbox }, USER);
    await store.create({ title: "current", projectId: inbox }, USER);
    await store.assign(task.id, session("a1"), false, USER);
    const pushed: number[] = [];
    store.onChange((snapshot) => pushed.push(snapshot.tasks.length));

    await store.archive(after(Date.now(), 15), 14);
    expect(pushed).toEqual([1]);
    expect((await store.snapshot()).tasks.map((item) => item.title)).toEqual(["current"]);
    expect((await store.get(task.id))?.archivedAt).not.toBeNull();
    expect((await store.resolve("T-1"))?.id).toBe(task.id);
    expect(await store.list()).toHaveLength(2);

    // A change to an archived item is pushed too: here the plugin's own, as its holder's session ends.
    await store.release("a1");
    expect(pushed).toEqual([1, 1]);
  });
});

describe("leaving the archive", () => {
  async function archivedTask(store: TaskStore, projectId: TaskProjectId, status: Task["status"] = "done") {
    const task = await store.create({ title: "archived", status, projectId }, USER);
    await store.archive(after(Date.now(), 15), 14);
    return task;
  }

  it("does not happen with a status change, to a final status or another: the change is refused", async () => {
    const { store, inbox } = await temp.board();
    const task = await archivedTask(store, inbox);
    for (const status of ["todo", "cancelled"] as const) {
      await expect(store.update(task.id, { status }, USER)).rejects.toBeInstanceOf(ArchivedItemError);
    }
    const stored = await store.get(task.id);
    expect([stored?.status, stored?.archivedAt !== null]).toEqual(["done", true]);
    expect((await store.history(task.id)).map((event) => event.type)).toEqual(["archived", "created"]);
  });

  it("does not happen when /ptask claims a task or a note: the claim is refused", async () => {
    const { store, inbox } = await temp.board();
    const task = await archivedTask(store, inbox);
    const note = await store.create({ title: "note", kind: "note", status: "processed", projectId: inbox }, USER);
    await store.archive(after(Date.now(), 15), 14);
    for (const item of [task, note]) {
      await expect(store.claim(item.key, session("a1"), false, USER, null)).rejects.toBeInstanceOf(ArchivedItemError);
      const stored = await store.get(item.id);
      expect([stored?.status, stored?.assignee, stored?.archivedAt !== null]).toEqual([item.status, null, true]);
    }
  });

  it("happens only with Restore, which keeps the status, is the user's change and restarts the wait", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "finished long ago", projectId: inbox }, USER);
    await store.update(task.id, { status: "done" }, USER);
    const note = await store.create({ title: "note", kind: "note", status: "discarded", projectId: inbox }, USER);
    // The task reached its status 30 days ago, so the wait can only count from the restore.
    const longAgo = new Date(Date.now() - 30 * DAY).toISOString();
    temp.sqlite().prepare("UPDATE events SET at = ? WHERE item_id = ?").run(longAgo, task.id);
    await store.archive(after(Date.now(), 15), 14);
    const archived = await store.get(task.id);
    const archivedAt = archived?.archivedAt;

    const back = await store.restore(task.id, USER);
    expect([back.status, back.archivedAt]).toEqual(["done", null]);
    // Like archiving, Restore does not count as a change of the item: its place in the order stays.
    expect(back.updatedAt).toBe(archived?.updatedAt);
    expect((await store.snapshot()).tasks.map((item) => item.id)).toEqual([task.id]);
    const [restoring, ...earlier] = await store.history(task.id);
    expect(restoring).toMatchObject({ type: "restored", actor: USER, changes: { archivedAt: { old: archivedAt, new: null } } });
    expect(restoring && describeEvent(restoring, () => null)).toMatch(/restored/);
    expect(earlier.map((event) => event.type)).toEqual(["archived", "updated", "created"]);

    const restoredAt = await lastEventAt(store, back);
    expect(await store.archive(after(restoredAt, 14, -1), 14)).toEqual([]);
    expect((await store.archive(after(restoredAt, 14), 14)).map((item) => item.id)).toEqual([task.id]);

    const backNote = await store.restore(note.id, USER);
    expect([backNote.status, backNote.archivedAt]).toEqual(["discarded", null]);
  });

  it("is refused by Restore for an item on the board and for an unknown one, with nothing written", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "on the board", status: "done", projectId: inbox }, USER);
    await expect(store.restore(task.id, USER)).rejects.toThrow(`${task.key} is not archived.`);
    await expect(store.restore(task.id + 1, USER)).rejects.toThrow(/does not exist/);
    expect((await store.history(task.id)).map((event) => event.type)).toEqual(["created"]);
  });
});

describe("the archive page", () => {
  it("lists archived items newest first, filtered by text and project, in pages, with every project", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    const titles = ["apple pie", "apple tart", "banana bread"];
    for (const title of titles) await store.create({ title, status: "done", projectId: alpha }, USER);
    await store.create({ title: "apple juice", status: "done", projectId: beta }, USER);
    await store.create({ title: "apple inbox", status: "done", projectId: inbox }, USER);
    await store.create({ title: "apple open", projectId: alpha }, USER);
    // Archived together, so the newest item comes first.
    await store.archive(after(Date.now(), 15), 14);

    const all = await store.archived({ query: "", projectId: null, offset: 0, limit: 10 });
    expect(all.total).toBe(5);
    expect(new Set(all.projectIds)).toEqual(new Set([alpha, beta, inbox]));

    const apples = await store.archived({ query: "APPLE", projectId: alpha, offset: 0, limit: 1 });
    expect(apples.total).toBe(2);
    expect(apples.items.map((item) => item.title)).toEqual(["apple tart"]);
    const next = await store.archived({ query: "apple", projectId: alpha, offset: 1, limit: 1 });
    expect(next.items.map((item) => item.title)).toEqual(["apple pie"]);
    const unlinked = await store.archived({ query: "", projectId: inbox, offset: 0, limit: 10 });
    expect(unlinked.items.map((item) => item.title)).toEqual(["apple inbox"]);
    // The projects stay complete while the query narrows the page.
    expect((await store.archived({ query: "banana", projectId: alpha, offset: 0, limit: 10 })).projectIds).toHaveLength(3);
  });

  it("loads past the RPC per-call limit in offset slices and deduplicates shifts across slices", async () => {
    const alpha = taskProjectIdSchema.parse("tp_alpha");
    const calls: { offset: number; limit: number }[] = [];
    const total = ARCHIVE_MAX_LIMIT + 75;
    const makeTask = (id: number): Task => ({
      id,
      kind: "task",
      key: `ALP-${id}`,
      number: id,
      formerPlaces: [],
      formerKeys: [],
      title: `task ${id}`,
      description: "",
      status: "done",
      projectId: alpha,
      projectName: "alpha",
      parentId: null,
      produced: [],
      assignee: null,
      releasedFrom: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      attachments: [],
      archivedAt: "2026-12-02T00:00:00.000Z",
      progress: null,
    });
    const all = Array.from({ length: total }, (_, index) => makeTask(index + 1));

    const loaded = await loadArchived(async (offset, limit) => {
      // Every slice must satisfy the RPC schema's per-call limit.
      const parsed = archivedTasksRpc.input.parse({ query: "", projectId: null, offset, limit });
      calls.push({ offset: parsed.offset, limit: parsed.limit });
      return { items: all.slice(parsed.offset, parsed.offset + parsed.limit), total, projectIds: [alpha] };
    }, ARCHIVE_MAX_LIMIT + 50);

    expect(calls).toEqual([
      { offset: 0, limit: ARCHIVE_MAX_LIMIT },
      { offset: ARCHIVE_MAX_LIMIT, limit: 50 },
    ]);
    expect(loaded.items).toHaveLength(ARCHIVE_MAX_LIMIT + 50);
    expect(loaded.total).toBe(total);
    expect(loaded.projectIds).toEqual([alpha]);

    // If a new archived item shifts the window between slices, overlapping ids are not duplicated.
    let slice = 0;
    const shifted = await loadArchived(
      async (offset, limit) => {
        slice += 1;
        const start = slice === 2 ? offset - 1 : offset;
        return { items: all.slice(start, start + limit), total, projectIds: [alpha] };
      },
      5,
      { chunkSize: 3 },
    );
    expect(shifted.items.map((item) => item.id)).toEqual([1, 2, 3, 4]);

    // Cancelling stops before requesting subsequent slices.
    let fetched = 0;
    await loadArchived(
      async (offset, limit) => {
        fetched += 1;
        return { items: all.slice(offset, offset + limit), total, projectIds: [alpha] };
      },
      10,
      { chunkSize: 3, cancelled: () => fetched >= 1 },
    );
    expect(fetched).toBe(1);
  });
});

describe("archived items the board still names", () => {
  it("counts an epic's archived tasks and relates them both ways", async () => {
    const { store, inbox } = await temp.board();
    const epic = await store.create({ title: "epic", kind: "epic", projectId: inbox }, USER);
    for (const title of ["a", "b", "c"]) await store.create({ title, parentId: epic.id, status: "done", projectId: inbox }, USER);
    const open = await store.create({ title: "d", parentId: epic.id, projectId: inbox }, USER);
    await store.archive(after(Date.now(), 15), 14);

    const onBoard = (await store.snapshot()).tasks.find((item) => item.id === epic.id);
    expect(onBoard?.progress).toEqual({ done: 3, total: 4 });
    expect((await store.related(epic.id)).map((item) => item.title).sort()).toEqual(["a", "b", "c"]);
    expect(await store.related(open.id)).toEqual([]);
  });

  it("relates a note and its archived produced task both ways", async () => {
    const { store, inbox } = await temp.board();
    const note = await store.create({ title: "note", kind: "note", projectId: inbox }, USER);
    const task = await store.create({ title: "task", status: "done", projectId: inbox }, USER);
    await store.update(note.id, { produced: [task.id], status: "processed" }, USER);
    await store.archive(after(Date.now(), 15), 14);
    expect((await store.related(note.id)).map((item) => item.id)).toEqual([task.id]);
    expect((await store.related(task.id)).map((item) => item.id)).toEqual([note.id]);
  });

  it("names the archived epic of a task on the board, and no other", async () => {
    const { store, inbox } = await temp.board();
    const epic = await store.create({ title: "the epic", kind: "epic", status: "done", projectId: inbox }, USER);
    const lonely = await store.create({ title: "lonely", kind: "epic", status: "done", projectId: inbox }, USER);
    const task = await store.create({ title: "open task", parentId: epic.id, projectId: inbox }, USER);
    await store.archive(after(Date.now(), 15), 14);
    expect((await store.get(lonely.id))?.archivedAt).not.toBeNull();

    expect((await store.snapshot()).archivedEpics).toEqual([{ id: epic.id, key: epic.key, title: "the epic" }]);
    await store.update(task.id, { parentId: null }, USER);
    expect((await store.snapshot()).archivedEpics).toEqual([]);
  });
});
