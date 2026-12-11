import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { describeEvent, SYSTEM, type Task, USER } from "../shared/tasks.ts";
import { nameOf, session, tempStores } from "./helpers.ts";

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
    const store = temp.open();
    const task = await store.create({ title: "finish me" }, nameOf, USER);
    const done = await store.update(task.id, { status: "done" }, nameOf, USER);
    const since = await lastEventAt(store, done);
    // A later edit does not restart the wait.
    await store.update(task.id, { title: "finished" }, nameOf, USER);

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
    const store = temp.open();
    const task = await store.create({ title: "already done", status: "done" }, nameOf, USER);
    const created = Date.parse(task.updatedAt);
    expect(await store.archive(after(created, 14, -1), 14)).toEqual([]);
    expect((await store.archive(after(created, 14), 14)).map((item) => item.id)).toEqual([task.id]);
  });

  it("takes cancelled tasks and processed and discarded notes, never review or open items", async () => {
    const store = temp.open();
    const start = Date.now();
    const make = (title: string, kind: Task["kind"], status: Task["status"]) => store.create({ title, kind, status }, nameOf, USER);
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
    const store = temp.open();
    const task = await store.create({ title: "old", status: "done" }, nameOf, USER);
    await store.create({ title: "current" }, nameOf, USER);
    const pushed: number[] = [];
    store.onChange((snapshot) => pushed.push(snapshot.tasks.length));

    await store.archive(after(Date.now(), 15), 14);
    expect(pushed).toEqual([1]);
    expect((await store.snapshot()).tasks.map((item) => item.title)).toEqual(["current"]);
    expect((await store.get(task.id))?.archivedAt).not.toBeNull();
    expect((await store.resolve("T-1"))?.id).toBe(task.id);
    expect(await store.list()).toHaveLength(2);

    // A change to an archived item is pushed too.
    await store.update(task.id, { title: "older" }, nameOf, USER);
    expect(pushed).toEqual([1, 1]);
  });
});

describe("leaving the archive", () => {
  async function archivedTask(store: TaskStore, status: Task["status"] = "done") {
    const task = await store.create({ title: "archived", status }, nameOf, USER);
    await store.archive(after(Date.now(), 15), 14);
    return task;
  }

  it("happens with a status that is not final, in the same event", async () => {
    const store = temp.open();
    const task = await archivedTask(store);
    const reopened = await store.update(task.id, { status: "todo" }, nameOf, USER);
    expect(reopened.archivedAt).toBeNull();
    const [change] = await store.history(task.id);
    expect(change?.changes.status).toEqual({ old: "done", new: "todo" });
    expect(change?.changes.archivedAt?.new).toBeNull();
  });

  it("does not happen when the status moves between final ones", async () => {
    const store = temp.open();
    const task = await archivedTask(store);
    expect((await store.update(task.id, { status: "cancelled" }, nameOf, USER)).archivedAt).not.toBeNull();
  });

  it("happens when /ptask claims a task or a note", async () => {
    const store = temp.open();
    const task = await archivedTask(store);
    const note = await store.create({ title: "note", kind: "note", status: "processed" }, nameOf, USER);
    await store.archive(after(Date.now(), 15), 14);
    expect((await store.claim(task.key, session("a1"), false, USER)).archivedAt).toBeNull();
    const claimedNote = await store.claim(note.key, session("a1"), false, USER);
    expect([claimedNote.archivedAt, claimedNote.status]).toEqual([null, "processed"]);
  });

  it("happens with Restore, which keeps the status, is the user's change and restarts the wait", async () => {
    const store = temp.open();
    const task = await store.create({ title: "finished long ago" }, nameOf, USER);
    await store.update(task.id, { status: "done" }, nameOf, USER);
    const note = await store.create({ title: "note", kind: "note", status: "discarded" }, nameOf, USER);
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
    const store = temp.open();
    const task = await store.create({ title: "on the board", status: "done" }, nameOf, USER);
    await expect(store.restore(task.id, USER)).rejects.toThrow(`${task.key} is not archived.`);
    await expect(store.restore(task.id + 1, USER)).rejects.toThrow(/does not exist/);
    expect((await store.history(task.id)).map((event) => event.type)).toEqual(["created"]);
  });
});

describe("the archive page", () => {
  it("lists archived items newest first, filtered by text and board, in pages, with every project", async () => {
    const store = temp.open();
    const titles = ["apple pie", "apple tart", "banana bread"];
    for (const title of titles) await store.create({ title, status: "done", projectId: "prj_a" }, nameOf, USER);
    await store.create({ title: "apple juice", status: "done", projectId: "prj_b" }, nameOf, USER);
    await store.create({ title: "apple global", status: "done" }, nameOf, USER);
    await store.create({ title: "apple open", projectId: "prj_a" }, nameOf, USER);
    // Archived together, so the newest item comes first.
    await store.archive(after(Date.now(), 15), 14);

    const all = await store.archived({ query: "", boardId: null, offset: 0, limit: 10 });
    expect(all.total).toBe(5);
    expect(all.projects).toEqual([
      { id: "prj_a", name: "alpha" },
      { id: "prj_b", name: "beta" },
    ]);

    const apples = await store.archived({ query: "APPLE", boardId: "prj_a", offset: 0, limit: 1 });
    expect(apples.total).toBe(2);
    expect(apples.items.map((item) => item.title)).toEqual(["apple tart"]);
    const next = await store.archived({ query: "apple", boardId: "prj_a", offset: 1, limit: 1 });
    expect(next.items.map((item) => item.title)).toEqual(["apple pie"]);
    const global = await store.archived({ query: "", boardId: "global", offset: 0, limit: 10 });
    expect(global.items.map((item) => item.title)).toEqual(["apple global"]);
    // The projects stay complete while the query narrows the page.
    expect((await store.archived({ query: "banana", boardId: "prj_a", offset: 0, limit: 10 })).projects).toHaveLength(2);
  });
});

describe("archived items the board still names", () => {
  it("counts an epic's archived tasks and relates them both ways", async () => {
    const store = temp.open();
    const epic = await store.create({ title: "epic", kind: "epic" }, nameOf, USER);
    for (const title of ["a", "b", "c"]) await store.create({ title, parentId: epic.id, status: "done" }, nameOf, USER);
    const open = await store.create({ title: "d", parentId: epic.id }, nameOf, USER);
    await store.archive(after(Date.now(), 15), 14);

    const onBoard = (await store.snapshot()).tasks.find((item) => item.id === epic.id);
    expect(onBoard?.progress).toEqual({ done: 3, total: 4 });
    expect((await store.related(epic.id)).map((item) => item.title).sort()).toEqual(["a", "b", "c"]);
    expect(await store.related(open.id)).toEqual([]);
  });

  it("relates a note and its archived produced task both ways", async () => {
    const store = temp.open();
    const note = await store.create({ title: "note", kind: "note" }, nameOf, USER);
    const task = await store.create({ title: "task", status: "done" }, nameOf, USER);
    await store.update(note.id, { produced: [task.id], status: "processed" }, nameOf, USER);
    await store.archive(after(Date.now(), 15), 14);
    expect((await store.related(note.id)).map((item) => item.id)).toEqual([task.id]);
    expect((await store.related(task.id)).map((item) => item.id)).toEqual([note.id]);
  });

  it("names the archived epic of a task on the board, and no other", async () => {
    const store = temp.open();
    const epic = await store.create({ title: "the epic", kind: "epic", status: "done" }, nameOf, USER);
    const lonely = await store.create({ title: "lonely", kind: "epic", status: "done" }, nameOf, USER);
    const task = await store.create({ title: "open task", parentId: epic.id }, nameOf, USER);
    await store.archive(after(Date.now(), 15), 14);
    expect((await store.get(lonely.id))?.archivedAt).not.toBeNull();

    expect((await store.snapshot()).archivedEpics).toEqual([{ id: epic.id, key: epic.key, title: "the epic" }]);
    await store.update(task.id, { parentId: null }, nameOf, USER);
    expect((await store.snapshot()).archivedEpics).toEqual([]);
  });
});
