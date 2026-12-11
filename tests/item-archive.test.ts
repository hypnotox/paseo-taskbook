import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openItemFate } from "../client/item-archive.ts";
import { ArchivedItemError, type TaskStore } from "../server/store.ts";
import type { TaskProjectId } from "../shared/projects.ts";
import { describeEvent, type Kind, NOTE_STATUSES, STATUSES, SYSTEM, type Task, USER } from "../shared/tasks.ts";
import { agent, session, tempStores } from "./helpers.ts";

const temp = tempStores();
const DAY = 24 * 60 * 60 * 1000;

/** What every refused change and take of an archived item says. */
const READ_ONLY = (key: string) => `${key} is archived and read-only until it is restored; the user can restore it in the Paseo app.`;

const eventCount = () => Number(temp.sqlite().prepare("SELECT count(*) AS n FROM events").get()?.n);

/** Lets the automatic archive take every item that is in a final status now. */
const archiveFinished = (store: TaskStore) => store.archive(new Date(Date.now() + 15 * DAY), 14);

/** Every status of every kind. */
const EVERY_STATUS: [Kind, Task["status"]][] = [
  ...STATUSES.flatMap((status): [Kind, Task["status"]][] => [
    ["task", status],
    ["epic", status],
  ]),
  ...NOTE_STATUSES.map((status): [Kind, Task["status"]] => ["note", status]),
];

describe("archiving an item by hand", () => {
  it("takes an item in any status of any kind off the board, with its status kept, as the user's change", async () => {
    const { store, inbox } = await temp.board();
    for (const [kind, status] of EVERY_STATUS) {
      const item = await store.create({ title: `${kind} ${status}`, kind, status, projectId: inbox }, USER);
      const archived = await store.archiveItem(item.id, USER);
      expect([archived.kind, archived.status, archived.archivedAt !== null]).toEqual([kind, status, true]);
      // Like the automatic archive, it does not count as a change of the item.
      expect(archived.updatedAt).toBe(item.updatedAt);
      const [event, ...earlier] = await store.history(item.id);
      expect(event).toMatchObject({ type: "archived", actor: USER, changes: { archivedAt: { old: null, new: archived.archivedAt } } });
      expect(event && describeEvent(event, () => null)).toBe("archived");
      expect(earlier.map((before) => before.type)).toEqual(["created"]);
    }

    expect((await store.snapshot()).tasks).toEqual([]);
    const page = await store.archived({ query: "", projectId: null, offset: 0, limit: 50 });
    expect(page.total).toBe(EVERY_STATUS.length);
    expect(page.items.map((item) => item.title).sort()).toEqual(EVERY_STATUS.map(([kind, status]) => `${kind} ${status}`).sort());
    expect((await store.list()).every((item) => item.archivedAt !== null)).toBe(true);
    // Keys keep resolving, and the automatic archive finds nothing left to do.
    expect((await store.resolve("T-1"))?.archivedAt).not.toBeNull();
    expect(await archiveFinished(store)).toEqual([]);
  });

  it("releases the item for good: no session that continues its holder inherits it", async () => {
    const { store, inbox } = await temp.board();
    const held = await store.create({ title: "held", status: "in_progress", projectId: inbox }, USER);
    const letGo = await store.create({ title: "held by an archived session", projectId: inbox }, USER);
    await store.assign(held.id, session("a1"), false, USER);
    await store.assign(letGo.id, session("a0"), false, USER);
    await store.release("a0");

    const archived = await store.archiveItem(held.id, USER);
    expect([archived.assignee, archived.releasedFrom, archived.status]).toEqual([null, null, "in_progress"]);
    const [event] = await store.history(held.id);
    expect(event).toMatchObject({ type: "archived", actor: USER, changes: { assignee: { old: session("a1"), new: null } } });
    expect(event && describeEvent(event, () => null)).toBe("archived, unassigned");
    expect((await store.archiveItem(letGo.id, USER)).releasedFrom).toBeNull();

    expect(await store.inherit("a1", session("a2"), null)).toBe(0);
    expect(await store.inherit("a0", session("a3"), null)).toBe(0);
    await store.restore(held.id, USER);
    expect(await store.inherit("a1", session("a2"), null)).toBe(0);
    expect((await store.get(held.id))?.assignee).toBeNull();
  });

  it("is refused for an archived item, an unknown one and an item of an archived project, with nothing written", async () => {
    const { store, alpha, inbox } = await temp.board();
    const task = await store.create({ title: "archived", projectId: inbox }, USER);
    const elsewhere = await store.create({ title: "in an archived project", projectId: alpha }, USER);
    await store.archiveItem(task.id, USER);
    await store.archiveProject(alpha, USER);
    const events = eventCount();

    await expect(store.archiveItem(task.id, USER)).rejects.toThrow("T-1 is archived already.");
    await expect(store.archiveItem(elsewhere.id + 1, USER)).rejects.toThrow(/does not exist/);
    await expect(store.archiveItem(elsewhere.id, USER)).rejects.toThrow(
      "ALP-1 is in the archived project alpha; the user can restore the project in the Paseo app.",
    );
    expect(eventCount()).toBe(events);
  });
});

describe("an archived item", () => {
  /**
   * A board whose project inbox holds two archived tasks with an attachment each: `T-1`, archived
   * by hand while in Todo, and `T-2`, done and taken by the automatic archive while the session
   * `a1` held it. Beside them an epic `T-3` and a note `T-n1` on the board.
   */
  async function archivedItems() {
    const board = await temp.board();
    const { store, inbox } = board;
    const file = join(temp.dir, "shot.png");
    writeFileSync(file, "png");
    const byHand = await store.create({ title: "by hand", status: "todo", projectId: inbox }, USER);
    const finished = await store.create({ title: "finished", status: "done", projectId: inbox }, USER);
    const epic = await store.create({ title: "epic", kind: "epic", projectId: inbox }, USER);
    const note = await store.create({ title: "note", kind: "note", projectId: inbox }, USER);
    const attachments = [
      await store.attachFile(byHand.id, file, "one.png", USER),
      await store.attachFile(finished.id, file, "two.png", USER),
    ];
    await store.assign(finished.id, session("a1"), false, USER);
    await store.archiveItem(byHand.id, USER);
    await archiveFinished(store);
    return { ...board, file, byHand, finished, epic, note, attachments };
  }

  /** Every change and take of the item that a user or an agent can ask for. */
  function changes(board: Awaited<ReturnType<typeof archivedItems>>, item: Task, attachmentId: number): [string, () => Promise<unknown>][] {
    const { store, alpha, epic, file } = board;
    return [
      ["title", () => store.update(item.id, { title: "renamed" }, USER)],
      ["description", () => store.update(item.id, { description: "more" }, agent("a1"))],
      ["a status that is not final", () => store.update(item.id, { status: "in_progress" }, USER)],
      ["a final status", () => store.update(item.id, { status: "cancelled" }, USER)],
      ["kind", () => store.update(item.id, { kind: "epic" }, USER)],
      ["project", () => store.update(item.id, { projectId: alpha }, USER)],
      ["epic", () => store.update(item.id, { parentId: epic.id }, agent("a1"))],
      ["assign", () => store.assign(item.id, session("a2"), true, USER)],
      ["unassign", () => store.assign(item.id, null, false, agent("a1"))],
      ["/ptask", () => store.claim(item.key, session("a2"), true, USER, null)],
      ["attach", () => store.attachFile(item.id, file, "more.png", USER)],
      ["detach", () => store.detach(item.id, attachmentId, USER)],
      ["delete by an agent", () => store.delete(item.id, agent("a1"))],
    ];
  }

  it("refuses every change and every take until it is restored, whoever asks, with nothing written", async () => {
    const board = await archivedItems();
    const { store, byHand, finished, note, attachments } = board;
    const events = eventCount();
    const states = async () => [await store.get(byHand.id), await store.get(finished.id), await store.get(note.id)];
    const before = await states();

    const attempts = [...changes(board, byHand, attachments[0]?.id ?? 0), ...changes(board, finished, attachments[1]?.id ?? 0)];
    for (const [what, change] of attempts) {
      const refusal = await change().then(
        () => null,
        (err: unknown) => err,
      );
      expect([what, refusal instanceof ArchivedItemError]).toEqual([what, true]);
    }
    await expect(store.update(byHand.id, { title: "renamed" }, USER)).rejects.toThrow(READ_ONLY("T-1"));
    await expect(store.claim("T-2", session("a2"), true, USER, null)).rejects.toThrow(READ_ONLY("T-2"));
    // A note's links are the note's own: an archived note takes none, while an archived item can still be linked to.
    await store.archiveItem(note.id, USER);
    await expect(store.update(note.id, { produced: [byHand.id], status: "processed" }, USER)).rejects.toThrow(READ_ONLY("T-n1"));
    await store.restore(note.id, USER);
    expect((await store.update(note.id, { produced: [byHand.id] }, USER)).produced).toEqual([byHand.id]);

    // Only the note's own archive, restore and link were written.
    expect(eventCount()).toBe(events + 3);
    expect((await states()).slice(0, 2)).toEqual(before.slice(0, 2));
    expect((await store.snapshot()).tasks.map((item) => item.title).sort()).toEqual(["epic", "note"]);
  });

  it("comes back through Restore, with its status, and takes changes again", async () => {
    const board = await archivedItems();
    const { store, byHand, finished, attachments } = board;

    const restored = await store.restore(byHand.id, USER);
    expect([restored.status, restored.archivedAt]).toEqual(["todo", null]);
    expect((await store.history(byHand.id))[0]).toMatchObject({ type: "restored", actor: USER });
    // Without the two that would take it out of its epic's reach.
    const possible = changes(board, byHand, attachments[0]?.id ?? 0).filter(([what]) => what !== "kind" && what !== "project");
    for (const [what, change] of possible) await expect(change().then(() => what)).resolves.toBe(what);
    expect(await store.get(byHand.id)).toBeNull();

    // The one the automatic archive took keeps its holder, and is due again the set days after the restore.
    const back = await store.restore(finished.id, USER);
    expect([back.status, back.archivedAt, back.assignee?.agentId]).toEqual(["done", null, "a1"]);
    const restoredAt = Date.parse((await store.history(finished.id))[0]?.at ?? "");
    expect(await store.archive(new Date(restoredAt + 14 * DAY - 1), 14)).toEqual([]);
    expect((await store.archive(new Date(restoredAt + 14 * DAY), 14)).map((item) => item.id)).toEqual([finished.id]);
  });

  it("can be deleted by the user", async () => {
    const { store, byHand, finished } = await archivedItems();
    expect(await store.delete(byHand.id, USER)).toBe(true);
    expect(await store.delete(finished.id, USER)).toBe(true);
    expect(await store.list()).toHaveLength(2);
  });

  it("still gets what the plugin does itself, and stays archived", async () => {
    const { store, inbox, byHand, finished, epic } = await archivedItems();
    const archivedAt = async (item: Task) => (await store.get(item.id))?.archivedAt;
    const [handAt, finishedAt] = [await archivedAt(byHand), await archivedAt(finished)];

    // Its holder's session is archived, and a session continues that one.
    await store.release("a1");
    expect(await store.get(finished.id)).toMatchObject({ assignee: null, releasedFrom: "a1", archivedAt: finishedAt });
    expect((await store.history(finished.id))[0]).toMatchObject({ type: "released", actor: SYSTEM });
    expect(await store.inherit("a1", session("a2"), null)).toBe(1);
    expect(await store.get(finished.id)).toMatchObject({ assignee: session("a2"), releasedFrom: null, archivedAt: finishedAt });

    // Its epic is deleted, by the user or by an agent.
    const child = await store.create({ title: "child", parentId: epic.id, projectId: inbox }, USER);
    await store.archiveItem(child.id, USER);
    await store.delete(epic.id, agent("a1"));
    const orphan = await store.get(child.id);
    expect([orphan?.parentId, orphan?.archivedAt !== null, orphan?.status]).toEqual([null, true, "backlog"]);

    // Its project is archived, which releases it, and restored.
    await store.archiveProject(inbox, USER);
    await store.restoreProject(inbox);
    expect(await store.get(finished.id)).toMatchObject({ assignee: null, releasedFrom: null, archivedAt: finishedAt });
    expect(await archivedAt(byHand)).toBe(handAt);
    expect((await store.snapshot()).tasks.map((item) => item.title)).toEqual(["note"]);
  });
});

describe("an archived project and the items archived by hand", () => {
  /** Each item of the project with its status and whether it is archived itself, read around the store. */
  const itemStates = (projectId: TaskProjectId) =>
    temp
      .sqlite()
      .prepare("SELECT title, status, archived_at IS NOT NULL AS archived FROM items WHERE board_id = ? ORDER BY id")
      .all(projectId)
      .map((row) => [row.title, row.status, row.archived]);

  it("leaves each item's own archive state as it was, through the project's archive and its restore", async () => {
    const { store, alpha } = await temp.board();
    const unfinished = await store.create({ title: "archived unfinished", status: "review", projectId: alpha }, USER);
    const onBoard = await store.create({ title: "on the board", status: "in_progress", projectId: alpha }, USER);
    const finished = await store.create({ title: "archived finished", status: "done", projectId: alpha }, USER);
    await store.assign(finished.id, session("a1"), false, USER);
    await store.archiveItem(unfinished.id, USER);
    await archiveFinished(store);
    const states = [
      ["archived unfinished", "review", 1],
      ["on the board", "in_progress", 0],
      ["archived finished", "done", 1],
    ];
    expect(itemStates(alpha)).toEqual(states);

    // The project's archive releases the archived item a session still holds, and leaves it archived.
    await store.archiveProject(alpha, USER);
    expect(itemStates(alpha)).toEqual(states);
    // The manual Archive is refused there like any other change, and so is Restore.
    await expect(store.archiveItem(onBoard.id, USER)).rejects.toThrow(/in the archived project alpha/);
    await expect(store.restore(unfinished.id, USER)).rejects.toThrow(/in the archived project alpha/);

    await store.restoreProject(alpha);
    expect(itemStates(alpha)).toEqual(states);
    expect((await store.get(finished.id))?.assignee).toBeNull();
    expect((await store.snapshot()).tasks.map((item) => item.title)).toEqual(["on the board"]);
    expect((await store.restore(unfinished.id, USER)).status).toBe("review");
  });
});

describe("an epic's progress", () => {
  it("leaves out its tasks archived while unfinished, and keeps counting its archived done tasks", async () => {
    const { store, inbox } = await temp.board();
    const epic = await store.create({ title: "epic", kind: "epic", projectId: inbox }, USER);
    const child = (title: string, status: Task["status"]) => store.create({ title, status, parentId: epic.id, projectId: inbox }, USER);
    const progress = async () => (await store.snapshot()).tasks.find((item) => item.id === epic.id)?.progress;
    const shelved = await child("shelved", "todo");
    const inReview = await child("in review", "review");
    const done = await child("done", "done");
    const doneByHand = await child("done, archived by hand", "done");
    await child("cancelled", "cancelled");
    await child("open", "backlog");
    expect(await progress()).toEqual({ done: 2, total: 5 });

    await store.archiveItem(shelved.id, USER);
    await store.archiveItem(inReview.id, USER);
    expect(await progress()).toEqual({ done: 2, total: 3 });
    await store.archiveItem(doneByHand.id, USER);
    await archiveFinished(store);
    expect((await store.get(done.id))?.archivedAt).not.toBeNull();
    expect(await progress()).toEqual({ done: 2, total: 3 });

    await store.restore(shelved.id, USER);
    expect(await progress()).toEqual({ done: 2, total: 4 });
  });

  it("is still counted for an epic archived by hand, whose tasks stay on the board, name it and change", async () => {
    const { store, inbox } = await temp.board();
    const epic = await store.create({ title: "the epic", kind: "epic", status: "in_progress", projectId: inbox }, USER);
    const task = await store.create({ title: "task", parentId: epic.id, projectId: inbox }, USER);
    await store.archiveItem(epic.id, USER);

    const snapshot = await store.snapshot();
    expect(snapshot.tasks.map((item) => [item.title, item.parentId])).toEqual([["task", epic.id]]);
    expect(snapshot.archivedEpics).toEqual([{ id: epic.id, key: epic.key, title: "the epic" }]);
    await store.update(task.id, { status: "done" }, USER);
    expect((await store.get(epic.id))?.progress).toEqual({ done: 1, total: 1 });
  });
});

describe("the item a board panel has open", () => {
  const onBoard = { archivedAt: null };
  const archived = { archivedAt: "2026-12-01T00:00:00.000Z" };

  it("left the board when it was opened from there and is no longer on it: the daemon says where to", () => {
    expect(openItemFate(onBoard, false, true)).toBe("left");
    // Before the board has arrived, no item is on it.
    expect(openItemFate(onBoard, false, false)).toBe("same");
    expect(openItemFate(onBoard, true, true)).toBe("same");
  });

  it("returned when it was opened archived and is on the board again, so that leaving it again is noticed", () => {
    expect(openItemFate(archived, true, true)).toBe("returned");
    expect(openItemFate(archived, false, true)).toBe("same");
  });
});
