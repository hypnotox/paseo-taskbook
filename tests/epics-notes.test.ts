import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import type { TaskProjectId } from "../shared/projects.ts";
import { USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();

async function epicWithTasks(store: TaskStore, projectId: TaskProjectId) {
  const epic = await store.create({ title: "epic", kind: "epic", projectId }, USER);
  const first = await store.create({ title: "first", projectId, parentId: epic.id }, USER);
  const second = await store.create({ title: "second", projectId, parentId: epic.id }, USER);
  return { epic, first, second };
}

describe("epics", () => {
  it("count their done tasks out of all but cancelled ones", async () => {
    const { store, alpha } = await temp.board();
    const { epic, first, second } = await epicWithTasks(store, alpha);
    const third = await store.create({ title: "third", projectId: alpha, parentId: epic.id }, USER);
    await store.update(first.id, { status: "done" }, USER);
    await store.update(second.id, { status: "cancelled" }, USER);
    expect((await store.get(epic.id))?.progress).toEqual({ done: 1, total: 2 });
    expect((await store.get(third.id))?.progress).toBeNull();
  });

  it("are refused, with nothing written and no number used, where they do not fit", async () => {
    const { store, alpha, beta } = await temp.board();
    const epic = await store.create({ title: "epic", kind: "epic", projectId: alpha }, USER);
    const task = await store.create({ title: "task", projectId: alpha }, USER);
    const note = await store.create({ title: "note", kind: "note", projectId: alpha }, USER);
    const projects = await store.projects();
    const items = await store.list();

    const refused: [Parameters<TaskStore["create"]>[0], RegExp][] = [
      [{ title: "x", projectId: beta, parentId: epic.id }, /in another project/],
      [{ title: "x", projectId: alpha, parentId: task.id }, /not an epic/],
      [{ title: "x", projectId: alpha, parentId: note.id }, /not an epic/],
      [{ title: "x", projectId: alpha, parentId: 999 }, /does not exist/],
      [{ title: "x", projectId: alpha, kind: "epic", parentId: epic.id }, /Only tasks belong to an epic/],
      [{ title: "x", projectId: alpha, kind: "note", parentId: epic.id }, /Only tasks belong to an epic/],
      [{ title: "x", projectId: alpha, status: "open" }, /not a status of a task/],
      [{ title: "x", projectId: alpha, kind: "note", status: "done" }, /not a status of a note/],
    ];
    for (const [input, error] of refused) await expect(store.create(input, USER)).rejects.toThrow(error);
    await expect(store.update(task.id, { parentId: task.id }, USER)).rejects.toThrow(/not an epic/);
    expect(await store.projects()).toEqual(projects);
    expect(await store.list()).toEqual(items);
  });

  it("are left by a task that moves, unless the move names an epic in the target project", async () => {
    const { store, alpha, beta } = await temp.board();
    const { epic, first, second } = await epicWithTasks(store, alpha);
    const target = await store.create({ title: "target epic", kind: "epic", projectId: beta }, USER);

    const moved = await store.update(first.id, { projectId: beta }, USER);
    expect(moved.parentId).toBeNull();
    const [move] = await store.history(first.id);
    expect(move?.changes.parentId).toEqual({ old: epic.id, new: null });

    const joined = await store.update(second.id, { projectId: beta, parentId: target.id }, USER);
    expect(joined.parentId).toBe(target.id);
  });

  it("leave their tasks without an epic when they move or are deleted, with an event on each task", async () => {
    const { store, alpha, beta } = await temp.board();
    const moving = await epicWithTasks(store, alpha);
    await store.update(moving.epic.id, { projectId: beta }, USER);
    for (const task of [moving.first, moving.second]) {
      expect((await store.get(task.id))?.parentId).toBeNull();
      expect((await store.history(task.id))[0]?.changes.parentId).toEqual({ old: moving.epic.id, new: null });
    }

    const deleting = await epicWithTasks(store, alpha);
    expect(await store.delete(deleting.epic.id, USER)).toBe(true);
    for (const task of [deleting.first, deleting.second]) {
      expect((await store.get(task.id))?.parentId).toBeNull();
      expect((await store.history(task.id))[0]?.changes.parentId).toEqual({ old: deleting.epic.id, new: null });
    }
  });

  it("turn into tasks only without tasks, and a task turning into an epic leaves its epic and keeps its key", async () => {
    const { store, alpha } = await temp.board();
    const { epic, first } = await epicWithTasks(store, alpha);
    await expect(store.update(epic.id, { kind: "task" }, USER)).rejects.toThrow(/remove them from it first/);

    const promoted = await store.update(first.id, { kind: "epic" }, USER);
    expect([promoted.kind, promoted.parentId, promoted.key]).toEqual(["epic", null, first.key]);
    const [change] = await store.history(first.id);
    expect(change?.changes).toEqual({ kind: { old: "task", new: "epic" }, parentId: { old: epic.id, new: null } });
  });
});

describe("notes", () => {
  it("never change kind, and statuses stay within their kind", async () => {
    const { store, inbox } = await temp.board();
    const note = await store.create({ title: "n", kind: "note", projectId: inbox }, USER);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    await expect(store.update(note.id, { kind: "task" }, USER)).rejects.toThrow(/stays one/);
    await expect(store.update(task.id, { kind: "note" }, USER)).rejects.toThrow(/stays one/);
    await expect(store.update(note.id, { status: "done" }, USER)).rejects.toThrow(/not a status of a note/);
    await expect(store.update(task.id, { status: "processed" }, USER)).rejects.toThrow(/not a status of a task/);
  });

  it("link to the tasks and epics they produced, as a set", async () => {
    const { store, inbox } = await temp.board();
    const note = await store.create({ title: "n", kind: "note", projectId: inbox }, USER);
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    const epic = await store.create({ title: "e", kind: "epic", projectId: inbox }, USER);
    const other = await store.create({ title: "other note", kind: "note", projectId: inbox }, USER);

    const linked = await store.update(note.id, { produced: [task.id, epic.id, task.id], status: "processed" }, USER);
    expect(linked.produced).toEqual([task.id, epic.id]);
    expect((await store.history(note.id))[0]?.changes.produced).toEqual({ old: [], new: [task.id, epic.id] });

    // The same links in another order are no change.
    await store.update(note.id, { produced: [epic.id, task.id] }, USER);
    expect(await store.history(note.id)).toHaveLength(2);

    await expect(store.update(note.id, { produced: [other.id] }, USER)).rejects.toThrow(/is a note/);
    await expect(store.update(note.id, { produced: [999] }, USER)).rejects.toThrow(/does not exist/);
    await expect(store.update(task.id, { produced: [epic.id] }, USER)).rejects.toThrow(/Only notes link/);
  });

  it("lose the link to a deleted item", async () => {
    const { store, inbox } = await temp.board();
    const note = await store.create({ title: "n", kind: "note", projectId: inbox }, USER);
    const kept = await store.create({ title: "kept", projectId: inbox }, USER);
    const gone = await store.create({ title: "gone", projectId: inbox }, USER);
    await store.update(note.id, { produced: [kept.id, gone.id] }, USER);
    await store.delete(gone.id, USER);
    expect((await store.get(note.id))?.produced).toEqual([kept.id]);
  });
});
