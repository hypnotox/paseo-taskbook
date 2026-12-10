import { describe, expect, it } from "vitest";
import { HeldError, UnknownKeyError } from "../server/store.ts";
import { DEFAULT_GLOBAL_KEY, GLOBAL_BOARD, SYSTEM, USER } from "../shared/tasks.ts";
import { agent, nameOf, session, tempStores } from "./helpers.ts";

const temp = tempStores();

function userVersion(): number {
  return Number(temp.sqlite().prepare("PRAGMA user_version").get()?.user_version);
}

describe("a new database", () => {
  it("starts with only the global board and the latest schema", async () => {
    const store = temp.open();
    expect(await store.boards()).toEqual({ [GLOBAL_BOARD]: { key: DEFAULT_GLOBAL_KEY, formerKeys: [], next: 1, nextNote: 1 } });
    store.close();

    // Opening it again keeps the schema and the data.
    const again = temp.open();
    expect(Object.keys(await again.boards())).toEqual([GLOBAL_BOARD]);
    expect(userVersion()).toBeGreaterThan(0);
  });

  it("uses WAL and foreign keys", async () => {
    const store = temp.open();
    await store.boards();
    expect(temp.sqlite().prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    await store.create({ title: "A" }, nameOf, USER);
    // Deleting an item takes its events along only when foreign keys are on.
    const { id } = (await store.list())[0] ?? { id: 0 };
    await store.delete(id, USER);
    expect(temp.sqlite().prepare("SELECT count(*) AS n FROM events").get()?.n).toBe(0);
  });

  it("is refused by a plugin older than its schema", async () => {
    const store = temp.open();
    await store.boards();
    store.close();
    const version = userVersion();
    temp.sqlite().exec(`PRAGMA user_version = ${version + 1}`);

    await expect(temp.open().boards()).rejects.toThrow(/newer than this plugin's/);
  });

  it("is refused once closed, instead of being reopened", async () => {
    const store = temp.open();
    await store.boards();
    store.close();
    await expect(store.boards()).rejects.toThrow(/closed by a plugin reload/);
  });
});

describe("numbering", () => {
  it("counts per board, with one series for tasks and epics and one for notes", async () => {
    const store = temp.open();
    const a1 = await store.create({ title: "a1", projectId: "prj_a" }, nameOf, USER);
    const a2 = await store.create({ title: "a2", projectId: "prj_a", kind: "epic" }, nameOf, USER);
    const an1 = await store.create({ title: "an1", projectId: "prj_a", kind: "note" }, nameOf, USER);
    const b1 = await store.create({ title: "b1", projectId: "prj_b" }, nameOf, USER);
    const t1 = await store.create({ title: "t1" }, nameOf, USER);
    expect([a1.key, a2.key, an1.key, b1.key, t1.key]).toEqual(["ALP-1", "ALP-2", "ALP-n1", "BET-1", "T-1"]);
    expect(a1.projectName).toBe("alpha");
  });

  it("gives each kind its default status", async () => {
    const store = temp.open();
    expect((await store.create({ title: "t" }, nameOf, USER)).status).toBe("backlog");
    expect((await store.create({ title: "e", kind: "epic" }, nameOf, USER)).status).toBe("backlog");
    expect((await store.create({ title: "n", kind: "note" }, nameOf, USER)).status).toBe("open");
  });

  it("never reuses a number, also after a delete or a move away", async () => {
    const store = temp.open();
    await store.create({ title: "1", projectId: "prj_a" }, nameOf, USER);
    const second = await store.create({ title: "2", projectId: "prj_a" }, nameOf, USER);
    const third = await store.create({ title: "3", projectId: "prj_a" }, nameOf, USER);
    await store.delete(third.id, USER);
    await store.update(second.id, { projectId: "prj_b" }, nameOf, USER);
    expect((await store.create({ title: "4", projectId: "prj_a" }, nameOf, USER)).key).toBe("ALP-4");
  });
});

describe("keys", () => {
  it("resolves current keys, refuses malformed ones and finds nothing for unknown ones", async () => {
    const store = temp.open();
    const note = await store.create({ title: "n", kind: "note" }, nameOf, USER);
    expect((await store.resolve("T-n1"))?.id).toBe(note.id);
    expect((await store.resolve("T-N1"))?.id).toBe(note.id);
    expect((await store.resolve("#T-n1"))?.id).toBe(note.id);
    expect(await store.resolve("T-1")).toBeNull();
    expect(await store.resolve("XX-1")).toBeNull();
    expect(await store.resolve("t-n1")).toBeNull();
  });

  it("explains an unknown and a malformed key", () => {
    expect(new UnknownKeyError("XX-99").message).toBe("No item XX-99 on the board.");
    expect(new UnknownKeyError("hl-12").message).toMatch(/is not a key/);
  });
});

describe("renaming a board key", () => {
  it("keeps the old key reserved and finding the board's items", async () => {
    const store = temp.open();
    const task = await store.create({ title: "First", projectId: "prj_a" }, nameOf, USER);
    const note = await store.create({ title: "Idea", projectId: "prj_a", kind: "note" }, nameOf, USER);

    const renamed = await store.setBoardKey("prj_a", "new");
    expect(renamed.key).toBe("NEW");
    expect(renamed.formerKeys).toEqual(["ALP"]);
    expect((await store.resolve("NEW-1"))?.id).toBe(task.id);
    expect((await store.resolve("ALP-1"))?.id).toBe(task.id);
    expect((await store.resolve("ALP-n1"))?.id).toBe(note.id);

    const back = await store.setBoardKey("prj_a", "ALP");
    expect(back.key).toBe("ALP");
    expect(back.formerKeys).toEqual(["NEW"]);
  });

  it("refuses a key another board uses or used, and an invalid key", async () => {
    const store = temp.open();
    await store.create({ title: "A", projectId: "prj_a" }, nameOf, USER);
    await store.create({ title: "B", projectId: "prj_b" }, nameOf, USER);
    await expect(store.setBoardKey("prj_b", "ALP")).rejects.toThrow(/already used by another board/);
    await store.setBoardKey("prj_a", "AX");
    await expect(store.setBoardKey("prj_b", "ALP")).rejects.toThrow(/already used by another board/);
    await expect(store.setBoardKey("prj_b", "T")).rejects.toThrow(/already used by another board/);
    for (const text of ["1AB", "A-B", "ABCDEFGHIJK", ""]) {
      await expect(store.setBoardKey("prj_b", text)).rejects.toThrow(/is not a valid key/);
    }
  });
});

describe("moving an item to another board", () => {
  it("gives it a number there while its old keys keep finding it, also after a key rename", async () => {
    const store = temp.open();
    await store.create({ title: "b", projectId: "prj_b" }, nameOf, USER);
    const task = await store.create({ title: "moving", projectId: "prj_a" }, nameOf, USER);
    const moved = await store.update(task.id, { projectId: "prj_b" }, nameOf, USER);
    expect(moved.key).toBe("BET-2");
    expect(moved.formerKeys).toEqual(["ALP-1"]);
    expect(moved.projectName).toBe("beta");

    await store.setBoardKey("prj_a", "AX");
    for (const key of ["ALP-1", "AX-1", "BET-2"]) expect((await store.resolve(key))?.id).toBe(task.id);

    const note = await store.create({ title: "n", projectId: "prj_a", kind: "note" }, nameOf, USER);
    const movedNote = await store.update(note.id, { projectId: null }, nameOf, USER);
    expect(movedNote.key).toBe("T-n1");
    expect((await store.resolve("ALP-n1"))?.id).toBe(note.id);
    // A note's move leaves the task series alone.
    expect((await store.boards())[GLOBAL_BOARD]?.next).toBe(1);
  });
});

describe("claiming", () => {
  it("is idempotent for the holder and refused for another session unless taken over", async () => {
    const store = temp.open();
    const task = await store.create({ title: "work" }, nameOf, USER);
    const claimed = await store.claim("T-1", session("a1"), false, agent("a1"));
    expect(claimed.status).toBe("in_progress");
    expect(claimed.assignee).toEqual(session("a1"));
    const events = (await store.history(task.id)).length;

    await store.claim("T-1", session("a1"), false, agent("a1"));
    expect(await store.history(task.id)).toHaveLength(events);

    await expect(store.claim("T-1", session("a2"), false, agent("a2"))).rejects.toBeInstanceOf(HeldError);
    await expect(store.assign(task.id, session("a2"), false, agent("a2"))).rejects.toBeInstanceOf(HeldError);
    expect((await store.claim("T-1", session("a2"), true, agent("a2"))).assignee?.agentId).toBe("a2");
  });

  it("keeps a note's status", async () => {
    const store = temp.open();
    await store.create({ title: "idea", kind: "note" }, nameOf, USER);
    expect((await store.claim("T-n1", session("a1"), false, agent("a1"))).status).toBe("open");
  });

  it("refuses unknown and malformed keys", async () => {
    const store = temp.open();
    await expect(store.claim("T-9", session("a1"), false, agent("a1"))).rejects.toBeInstanceOf(UnknownKeyError);
    await expect(store.claim("t-9", session("a1"), false, agent("a1"))).rejects.toThrow(/is not a key/);
  });

  it("lets exactly one of two simultaneous claims through, across connections", async () => {
    const first = temp.open();
    await first.create({ title: "contested" }, nameOf, USER);
    const second = temp.open();
    const results = await Promise.allSettled([
      first.claim("T-1", session("a1"), false, agent("a1")),
      second.claim("T-1", session("a2"), false, agent("a2")),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toBeInstanceOf(HeldError);
  });
});

describe("sessions ending and continuing", () => {
  it("releases an archived session's items without changing their place in the order", async () => {
    const store = temp.open();
    const task = await store.create({ title: "held" }, nameOf, USER);
    const held = await store.assign(task.id, session("a1"), false, USER);
    await store.release("a1");
    const released = await store.get(task.id);
    expect(released?.assignee).toBeNull();
    expect(released?.releasedFrom).toBe("a1");
    expect(released?.updatedAt).toBe(held.updatedAt);
    expect((await store.history(task.id))[0]).toMatchObject({ type: "released", actor: SYSTEM, undoable: false });
  });

  it("hands a session's items to its successor, before or after the session was archived", async () => {
    const store = temp.open();
    const early = await store.create({ title: "inherited before release" }, nameOf, USER);
    const late = await store.create({ title: "inherited after release" }, nameOf, USER);
    const other = await store.create({ title: "someone else's" }, nameOf, USER);
    await store.assign(early.id, session("old1"), false, USER);
    await store.assign(late.id, session("old2"), false, USER);
    await store.assign(other.id, session("x"), false, USER);

    expect(await store.inherit("old1", session("new1"))).toBe(1);
    await store.release("old1");
    expect((await store.get(early.id))?.assignee?.agentId).toBe("new1");

    await store.release("old2");
    expect(await store.inherit("old2", session("new2"))).toBe(1);
    expect((await store.get(late.id))?.assignee?.agentId).toBe("new2");
    expect((await store.get(late.id))?.releasedFrom).toBeNull();
    expect((await store.get(other.id))?.assignee?.agentId).toBe("x");
  });
});

describe("history", () => {
  it("records type, actor and old and new values, and nothing for a change that changes nothing", async () => {
    const store = temp.open();
    const task = await store.create({ title: "before" }, nameOf, USER);
    await store.update(task.id, { title: "after", status: "todo" }, nameOf, agent("a1", "Agent"));
    await store.update(task.id, { title: "after" }, nameOf, USER);
    const [updated, created, ...rest] = await store.history(task.id);
    expect(rest).toEqual([]);
    expect(created).toMatchObject({ type: "created", actor: USER, changes: {} });
    expect(updated).toMatchObject({
      type: "updated",
      actor: { kind: "agent", agentId: "a1", title: "Agent" },
      changes: { title: { old: "before", new: "after" }, status: { old: "backlog", new: "todo" } },
      undoable: true,
    });
  });

  it("refuses the history of an unknown item", async () => {
    await expect(temp.open().history(99)).rejects.toThrow(/does not exist/);
  });
});

describe("undo", () => {
  it("walks back change by change and refuses a stale event", async () => {
    const store = temp.open();
    const task = await store.create({ title: "one" }, nameOf, USER);
    await store.update(task.id, { title: "two" }, nameOf, USER);
    await store.update(task.id, { title: "three", status: "todo" }, nameOf, USER);
    const [latest, previous] = await store.history(task.id);

    await expect(store.undo(task.id, previous?.id ?? 0, USER)).rejects.toThrow(/changed meanwhile/);
    const once = await store.undo(task.id, latest?.id ?? 0, USER);
    expect([once.title, once.status]).toEqual(["two", "backlog"]);

    const next = (await store.history(task.id)).find((event) => event.undoable);
    expect(next?.id).toBe(previous?.id);
    expect((await store.undo(task.id, next?.id ?? 0, USER)).title).toBe("one");
    await expect(store.undo(task.id, 0, USER)).rejects.toThrow(/no change to undo/);
  });

  it("brings a moved item back to its old key, which stops being a former one", async () => {
    const store = temp.open();
    const task = await store.create({ title: "m", projectId: "prj_a" }, nameOf, USER);
    await store.update(task.id, { projectId: "prj_b" }, nameOf, USER);
    const [move] = await store.history(task.id);
    const back = await store.undo(task.id, move?.id ?? 0, USER);
    expect(back.key).toBe("ALP-1");
    expect(back.formerKeys).toEqual(["BET-1"]);
    expect((await store.resolve("BET-1"))?.id).toBe(task.id);
  });

  it("undoes an assignment and a claim", async () => {
    const store = temp.open();
    const task = await store.create({ title: "a" }, nameOf, USER);
    await store.assign(task.id, session("a1"), false, USER);
    const [assigned] = await store.history(task.id);
    expect((await store.undo(task.id, assigned?.id ?? 0, USER)).assignee).toBeNull();

    await store.claim("T-1", session("a2"), false, agent("a2"));
    const [claimed] = await store.history(task.id);
    const undone = await store.undo(task.id, claimed?.id ?? 0, USER);
    expect([undone.assignee, undone.status]).toEqual([null, "backlog"]);
  });
});

describe("another connection", () => {
  it("sees a hand edit at the next read", async () => {
    const store = temp.open();
    const task = await store.create({ title: "typed" }, nameOf, USER);
    temp.sqlite().prepare("UPDATE items SET title = ? WHERE id = ?").run("edited by hand", task.id);
    expect((await store.get(task.id))?.title).toBe("edited by hand");
  });
});

describe("change notifications", () => {
  it("push the board after a change and not after a change that changes nothing", async () => {
    const store = temp.open();
    const pushed: number[] = [];
    store.onChange((snapshot) => pushed.push(snapshot.tasks.length));
    const task = await store.create({ title: "x" }, nameOf, USER);
    await store.update(task.id, { title: "x" }, nameOf, USER);
    expect(pushed).toEqual([1]);
  });
});
