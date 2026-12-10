import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { USER } from "../shared/tasks.ts";
import { nameOf, tempStores } from "./helpers.ts";

const temp = tempStores();

async function epicWithTasks(store: TaskStore, projectId: string | null = "prj_a") {
  const epic = await store.create({ title: "epic", kind: "epic", projectId }, nameOf, USER);
  const first = await store.create({ title: "first", projectId, parentId: epic.id }, nameOf, USER);
  const second = await store.create({ title: "second", projectId, parentId: epic.id }, nameOf, USER);
  return { epic, first, second };
}

describe("epics", () => {
  it("count their done tasks out of all but cancelled ones", async () => {
    const store = temp.open();
    const { epic, first, second } = await epicWithTasks(store);
    const third = await store.create({ title: "third", projectId: "prj_a", parentId: epic.id }, nameOf, USER);
    await store.update(first.id, { status: "done" }, nameOf, USER);
    await store.update(second.id, { status: "cancelled" }, nameOf, USER);
    expect((await store.get(epic.id))?.progress).toEqual({ done: 1, total: 2 });
    expect((await store.get(third.id))?.progress).toBeNull();
  });

  it("are refused, with nothing written and no number used, where they do not fit", async () => {
    const store = temp.open();
    const epic = await store.create({ title: "epic", kind: "epic", projectId: "prj_a" }, nameOf, USER);
    const task = await store.create({ title: "task", projectId: "prj_a" }, nameOf, USER);
    const note = await store.create({ title: "note", kind: "note", projectId: "prj_a" }, nameOf, USER);
    const boards = await store.boards();
    const items = await store.list();

    const refused: [Parameters<TaskStore["create"]>[0], RegExp][] = [
      [{ title: "x", projectId: "prj_b", parentId: epic.id }, /on another board/],
      [{ title: "x", projectId: "prj_a", parentId: task.id }, /not an epic/],
      [{ title: "x", projectId: "prj_a", parentId: note.id }, /not an epic/],
      [{ title: "x", projectId: "prj_a", parentId: 999 }, /does not exist/],
      [{ title: "x", projectId: "prj_a", kind: "epic", parentId: epic.id }, /Only tasks belong to an epic/],
      [{ title: "x", projectId: "prj_a", kind: "note", parentId: epic.id }, /Only tasks belong to an epic/],
      [{ title: "x", projectId: "prj_a", status: "open" }, /not a status of a task/],
      [{ title: "x", projectId: "prj_a", kind: "note", status: "done" }, /not a status of a note/],
    ];
    for (const [input, error] of refused) await expect(store.create(input, nameOf, USER)).rejects.toThrow(error);
    await expect(store.update(task.id, { parentId: task.id }, nameOf, USER)).rejects.toThrow(/not an epic/);
    expect(await store.boards()).toEqual(boards);
    expect(await store.list()).toEqual(items);
  });

  it("are left by a task that moves, unless the move names an epic on the target board", async () => {
    const store = temp.open();
    const { epic, first, second } = await epicWithTasks(store);
    const target = await store.create({ title: "target epic", kind: "epic", projectId: "prj_b" }, nameOf, USER);

    const moved = await store.update(first.id, { projectId: "prj_b" }, nameOf, USER);
    expect(moved.parentId).toBeNull();
    const [move] = await store.history(first.id);
    expect(move?.changes.parentId).toEqual({ old: epic.id, new: null });
    const back = await store.undo(first.id, move?.id ?? 0, USER);
    expect([back.projectId, back.parentId]).toEqual(["prj_a", epic.id]);

    const joined = await store.update(second.id, { projectId: "prj_b", parentId: target.id }, nameOf, USER);
    expect(joined.parentId).toBe(target.id);
  });

  it("leave their tasks without an epic when they move or are deleted, with an event on each task", async () => {
    const store = temp.open();
    const moving = await epicWithTasks(store);
    await store.update(moving.epic.id, { projectId: "prj_b" }, nameOf, USER);
    for (const task of [moving.first, moving.second]) {
      expect((await store.get(task.id))?.parentId).toBeNull();
      expect((await store.history(task.id))[0]?.changes.parentId).toEqual({ old: moving.epic.id, new: null });
    }

    const deleting = await epicWithTasks(store);
    expect(await store.delete(deleting.epic.id, USER)).toBe(true);
    const [unparented] = await store.history(deleting.first.id);
    // Undo cannot bring a deleted epic back: the task stays without one.
    expect((await store.undo(deleting.first.id, unparented?.id ?? 0, USER)).parentId).toBeNull();
  });

  it("turn into tasks only without tasks, and a task turning into an epic leaves its epic and keeps its key", async () => {
    const store = temp.open();
    const { epic, first } = await epicWithTasks(store);
    await expect(store.update(epic.id, { kind: "task" }, nameOf, USER)).rejects.toThrow(/remove them from it first/);

    const promoted = await store.update(first.id, { kind: "epic" }, nameOf, USER);
    expect([promoted.kind, promoted.parentId, promoted.key]).toEqual(["epic", null, first.key]);
    const [change] = await store.history(first.id);
    const undone = await store.undo(first.id, change?.id ?? 0, USER);
    expect([undone.kind, undone.parentId]).toEqual(["task", epic.id]);
  });
});

describe("notes", () => {
  it("never change kind, and statuses stay within their kind", async () => {
    const store = temp.open();
    const note = await store.create({ title: "n", kind: "note" }, nameOf, USER);
    const task = await store.create({ title: "t" }, nameOf, USER);
    await expect(store.update(note.id, { kind: "task" }, nameOf, USER)).rejects.toThrow(/stays one/);
    await expect(store.update(task.id, { kind: "note" }, nameOf, USER)).rejects.toThrow(/stays one/);
    await expect(store.update(note.id, { status: "done" }, nameOf, USER)).rejects.toThrow(/not a status of a note/);
    await expect(store.update(task.id, { status: "processed" }, nameOf, USER)).rejects.toThrow(/not a status of a task/);
  });

  it("link to the tasks and epics they produced, as a set", async () => {
    const store = temp.open();
    const note = await store.create({ title: "n", kind: "note" }, nameOf, USER);
    const task = await store.create({ title: "t" }, nameOf, USER);
    const epic = await store.create({ title: "e", kind: "epic" }, nameOf, USER);
    const other = await store.create({ title: "other note", kind: "note" }, nameOf, USER);

    const linked = await store.update(note.id, { produced: [task.id, epic.id, task.id], status: "processed" }, nameOf, USER);
    expect(linked.produced).toEqual([task.id, epic.id]);
    expect((await store.history(note.id))[0]?.changes.produced).toEqual({ old: [], new: [task.id, epic.id] });

    // The same links in another order are no change.
    await store.update(note.id, { produced: [epic.id, task.id] }, nameOf, USER);
    expect(await store.history(note.id)).toHaveLength(2);

    await expect(store.update(note.id, { produced: [other.id] }, nameOf, USER)).rejects.toThrow(/is a note/);
    await expect(store.update(note.id, { produced: [999] }, nameOf, USER)).rejects.toThrow(/does not exist/);
    await expect(store.update(task.id, { produced: [epic.id] }, nameOf, USER)).rejects.toThrow(/Only notes link/);
  });

  it("lose the link to a deleted item, which undo does not bring back", async () => {
    const store = temp.open();
    const note = await store.create({ title: "n", kind: "note" }, nameOf, USER);
    const kept = await store.create({ title: "kept" }, nameOf, USER);
    const gone = await store.create({ title: "gone" }, nameOf, USER);
    await store.update(note.id, { produced: [kept.id, gone.id] }, nameOf, USER);
    await store.update(note.id, { produced: [kept.id] }, nameOf, USER);
    await store.delete(gone.id, USER);
    const [unlinked] = await store.history(note.id);
    expect((await store.undo(note.id, unlinked?.id ?? 0, USER)).produced).toEqual([kept.id]);
  });
});
