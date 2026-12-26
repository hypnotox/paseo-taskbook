import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../server/schema.ts";
import { HeldError, UnknownKeyError } from "../server/store.ts";
import { OWN_ONLY, taskProjectIdSchema } from "../shared/projects.ts";
import { describeEvent, SYSTEM, USER } from "../shared/tasks.ts";
import { agent, createFor, link, paseoId, session, tempStores, unlink } from "./helpers.ts";

const temp = tempStores();

function userVersion(): number {
  return Number(temp.sqlite().prepare("PRAGMA user_version").get()?.user_version);
}

describe("a new database", () => {
  it("starts without projects, on the latest schema", async () => {
    const store = temp.open();
    expect(await store.projects()).toEqual([]);
    const { id } = await store.createProject({ name: "kept" });
    store.close();

    // Opening it again keeps the schema and the data.
    const again = temp.open();
    expect((await again.projects()).map((project) => project.id)).toEqual([id]);
    expect(userVersion()).toBe(MIGRATIONS.length);
  });

  it("uses WAL and foreign keys", async () => {
    const { store, inbox } = await temp.board();
    expect(temp.sqlite().prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    await store.create({ title: "A", projectId: inbox }, USER);
    // Deleting an item takes its events along only when foreign keys are on.
    const { id } = (await store.list())[0] ?? { id: 0 };
    await store.delete(id, USER);
    expect(temp.sqlite().prepare("SELECT count(*) AS n FROM events").get()?.n).toBe(0);
  });

  it("is refused by a plugin older than its schema", async () => {
    const store = temp.open();
    await store.projects();
    store.close();
    const version = userVersion();
    temp.sqlite().exec(`PRAGMA user_version = ${version + 1}`);

    await expect(temp.open().projects()).rejects.toThrow(/newer than this plugin's/);
  });

  it("is refused once closed, instead of being reopened", async () => {
    const store = temp.open();
    await store.projects();
    store.close();
    await expect(store.projects()).rejects.toThrow(/closed by a plugin reload/);
  });
});

describe("projects", () => {
  it("are created with a trimmed name, their own id and a key suggested from the name", async () => {
    const store = temp.open();
    const shop = await store.createProject({ name: "  Web shop " });
    expect(shop).toEqual({
      id: shop.id,
      kind: "meta",
      name: "Web shop",
      key: "WS",
      formerKeys: [],
      next: 1,
      nextNote: 1,
      links: [],
      defaultAccess: OWN_ONLY,
      archivedAt: null,
    });
    expect(shop.id).toMatch(/^tp_[0-9a-f]{12}$/);
    // A suggestion another project uses, also as a former key, is made unique.
    await store.setProjectKey(shop.id, "SHOP");
    expect((await store.createProject({ name: "web site" })).key).toBe("WS2");
    expect((await store.createProject({ name: "With key", key: "wk" })).key).toBe("WK");
    expect((await store.projects()).map((project) => project.name)).toEqual(["Web shop", "web site", "With key"]);
  });

  it("refuse a name that is empty, reserved or taken without regard to case, and a key that is invalid or taken", async () => {
    const { store, alpha } = await temp.board();
    const before = await store.projects();
    for (const name of ["", "   "]) await expect(store.createProject({ name })).rejects.toThrow(/needs a name/);
    for (const name of ["all", "Own", " current "]) await expect(store.createProject({ name })).rejects.toThrow(/reserved/);
    for (const name of ["alpha", " ALPHA", "Beta"]) await expect(store.createProject({ name })).rejects.toThrow(/already named/);
    await expect(store.createProject({ name: "delta", key: "1x" })).rejects.toThrow(/is not a valid key/);
    await expect(store.createProject({ name: "delta", key: "alp" })).rejects.toThrow(/already used by another project/);
    await store.setProjectKey(alpha, "AX");
    await expect(store.createProject({ name: "delta", key: "ALP" })).rejects.toThrow(/already used by another project/);
    expect((await store.projects()).map((project) => project.name)).toEqual(before.map((project) => project.name));
  });

  it("are renamed for all their items at once, without an event on any", async () => {
    const { store, alpha, beta } = await temp.board();
    const task = await store.create({ title: "t", projectId: alpha }, USER);
    const pushed: string[][] = [];
    store.onChange((snapshot) => pushed.push(snapshot.tasks.map((item) => item.projectName)));

    expect((await store.renameProject(alpha, " Alpha Centauri ")).name).toBe("Alpha Centauri");
    expect((await store.get(task.id))?.projectName).toBe("Alpha Centauri");
    expect(pushed).toEqual([["Alpha Centauri"]]);
    expect(await store.history(task.id)).toHaveLength(1);
    // Its key and its items' keys stay.
    expect((await store.resolve("ALP-1"))?.id).toBe(task.id);

    // The same name in another case is its own, another project's is not.
    expect((await store.renameProject(alpha, "ALPHA centauri")).name).toBe("ALPHA centauri");
    await expect(store.renameProject(beta, "alpha CENTAURI")).rejects.toThrow(/already named/);
    await expect(store.renameProject(beta, "own")).rejects.toThrow(/reserved/);
    await expect(store.renameProject(beta, " ")).rejects.toThrow(/needs a name/);
    await store.renameProject(alpha, "ALPHA centauri");
    expect(pushed).toHaveLength(2);
  });

  it("exist only once created: no item, move, key, link or draft makes one", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "t", projectId: inbox }, USER);
    const before = await store.projects();
    for (const id of ["prj_a", "global", "tp_000000000000"].map((text) => taskProjectIdSchema.parse(text))) {
      await expect(store.create({ title: "x", projectId: id }, USER)).rejects.toThrow(/does not exist/);
      await expect(store.update(task.id, { projectId: id }, USER)).rejects.toThrow(/does not exist/);
      await expect(store.setProjectKey(id, "NEW")).rejects.toThrow(/does not exist/);
      await expect(store.renameProject(id, "new")).rejects.toThrow(/does not exist/);
      await expect(link(store, id, "prj_x")).rejects.toThrow(/does not exist/);
      const fields = { kind: "task" as const, title: "typed", description: "", status: "backlog" as const, projectId: id, parentId: null };
      await expect(store.saveDraft({ projectId: id, series: "task" }, fields, null)).rejects.toThrow(/does not exist/);
    }
    expect(await store.projects()).toEqual(before);
    expect(await store.get(task.id)).toEqual(task);
  });

  it("are not made by a stale draft that names one", async () => {
    const { store, inbox } = await temp.board();
    const before = await store.projects();
    // As a draft from before task projects could look: for a Paseo project, by its id.
    const fields = JSON.stringify({ kind: "task", title: "stale", description: "", status: "todo", projectId: "prj_a", parentId: null });
    temp
      .sqlite()
      .prepare("INSERT INTO drafts (board_id, series, fields, base_updated_at, saved_at) VALUES ('prj_a', 'task', ?, NULL, ?)")
      .run(fields, "2026-01-01T00:00:00.000Z");
    const draft = await store.draft({ projectId: taskProjectIdSchema.parse("prj_a"), series: "task" });
    expect(draft?.fields.title).toBe("stale");

    await expect(store.create(draft?.fields ?? { title: "", projectId: inbox }, USER)).rejects.toThrow(/does not exist/);
    expect(await store.projects()).toEqual(before);
    expect(await store.list()).toEqual([]);
  });
});

describe("links to Paseo projects", () => {
  it("replaces a project board's folder only when free and keeps other memberships and folder metadata", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    await store.refreshLinks([{ id: paseoId("prj_a"), name: "alpha checkout", rootPath: "/work/alpha" }]);
    await link(store, inbox, "prj_a");
    await expect(link(store, beta, "prj_a")).rejects.toThrow(/already/);
    const second = await link(store, alpha, "prj_a2");
    expect(second.links.map((link) => link.paseoProjectId)).toEqual(["prj_a2"]);
    const moved = await link(store, beta, "prj_a");
    expect(moved.links).toEqual([{ paseoProjectId: "prj_a", name: "alpha checkout", rootPath: "/work/alpha" }]);
    expect((await store.projects()).find((board) => board.id === inbox)?.links).toEqual(moved.links);
  });

  it("removes a specific meta membership and refuses missing links and project board unlinking", async () => {
    const { store, alpha, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await expect(unlink(store, alpha, "prj_a")).rejects.toThrow(/project board/);
    expect(await unlink(store, inbox, "prj_a")).toMatchObject({ id: inbox, links: [] });
    await expect(unlink(store, inbox, "prj_a")).rejects.toThrow(/not linked/);
    await expect(unlink(store, inbox, "prj_never")).rejects.toThrow(/not linked/);
  });

  it("are made with a new project in one change when its folder is named, keeping a link the folder had", async () => {
    const { store, alpha } = await temp.board();
    await store.refreshLinks([{ id: paseoId("prj_a"), name: "alpha checkout", rootPath: "/work/alpha" }]);
    const pushes: number[] = [];
    store.onChange(({ projects }) => pushes.push(projects.length));

    const fresh = await createFor(store, { name: "Fresh", paseoProjectId: paseoId("prj_new") });
    expect(fresh).toMatchObject({ name: "Fresh", key: "FRE", links: [{ paseoProjectId: "prj_new", name: null, rootPath: null }] });
    const taken = await createFor(store, { name: "Second home", kind: "meta", key: "sh", paseoProjectId: paseoId("prj_a") });
    expect(taken).toMatchObject({ key: "SH", links: [{ paseoProjectId: "prj_a", name: "alpha checkout", rootPath: "/work/alpha" }] });
    expect((await store.projects()).find((project) => project.id === alpha)?.links).toEqual(taken.links);
    // One push per project: no app ever sees the project without its link.
    expect(pushes).toEqual([5, 6]);
  });

  it("are never made by the call that skips the release", async () => {
    const { store } = await temp.board();
    await expect(store.createProject({ name: "Fresh", paseoProjectId: paseoId("prj_new") })).rejects.toThrow(/createProjectReleasing/);
    expect((await store.projects()).map((project) => project.name)).not.toContain("Fresh");
  });

  it("leave no project behind when the link of a new project fails", async () => {
    const store = temp.open();
    await store.createProject({ name: "kept" });
    // A hand-made trigger stands in for any failure of the link's write.
    temp.sqlite().exec("CREATE TRIGGER refuse_links BEFORE INSERT ON board_links BEGIN SELECT RAISE(ABORT, 'link refused'); END");
    let pushes = 0;
    store.onChange(() => pushes++);
    await expect(createFor(store, { name: "half", paseoProjectId: paseoId("prj_a") })).rejects.toThrow(/link refused/);
    expect((await store.projects()).map((project) => project.name)).toEqual(["kept"]);
    expect(pushes).toBe(0);
    // The name and the suggested key are free again.
    temp.sqlite().exec("DROP TRIGGER refuse_links");
    expect(await createFor(store, { name: "half", paseoProjectId: paseoId("prj_a") })).toMatchObject({ key: "HAL" });
  });

  it("write, and push, only when something differs", async () => {
    const { store, alpha, beta } = await temp.board();
    let pushes = 0;
    store.onChange(() => pushes++);
    const listed = [
      { id: paseoId("prj_a"), name: "alpha", rootPath: "/work/alpha" },
      { id: paseoId("prj_unlinked"), name: "other", rootPath: "/work/other" },
    ];
    await store.refreshLinks(listed);
    expect(pushes).toBe(1);
    await store.refreshLinks(listed);
    await link(store, alpha, "prj_a");
    expect(pushes).toBe(1);

    // A renamed or moved folder is followed; a link Paseo no longer lists keeps what it had.
    await store.refreshLinks([{ id: paseoId("prj_a"), name: "alpha", rootPath: "/moved/alpha" }]);
    await store.refreshLinks([]);
    expect(pushes).toBe(2);
    const projects = await store.projects();
    expect(projects.find((project) => project.id === alpha)?.links).toEqual([
      { paseoProjectId: "prj_a", name: "alpha", rootPath: "/moved/alpha" },
    ]);
    expect(projects.find((project) => project.id === beta)?.links).toEqual([{ paseoProjectId: "prj_b", name: null, rootPath: null }]);
  });
});

describe("numbering", () => {
  it("counts per board, with one series for tasks and epics and one for notes", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    const a1 = await store.create({ title: "a1", projectId: alpha }, USER);
    const a2 = await store.create({ title: "a2", projectId: alpha, kind: "epic" }, USER);
    const an1 = await store.create({ title: "an1", projectId: alpha, kind: "note" }, USER);
    const b1 = await store.create({ title: "b1", projectId: beta }, USER);
    const t1 = await store.create({ title: "t1", projectId: inbox }, USER);
    expect([a1.key, a2.key, an1.key, b1.key, t1.key]).toEqual(["ALP-1", "ALP-2", "ALP-n1", "BET-1", "T-1"]);
    expect(a1.projectName).toBe("alpha");
  });

  it("gives each kind its default status", async () => {
    const { store, inbox } = await temp.board();
    expect((await store.create({ title: "t", projectId: inbox }, USER)).status).toBe("backlog");
    expect((await store.create({ title: "e", kind: "epic", projectId: inbox }, USER)).status).toBe("backlog");
    expect((await store.create({ title: "n", kind: "note", projectId: inbox }, USER)).status).toBe("open");
  });

  it("never reuses a number, also after a delete or a move away", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.create({ title: "1", projectId: alpha }, USER);
    const second = await store.create({ title: "2", projectId: alpha }, USER);
    const third = await store.create({ title: "3", projectId: alpha }, USER);
    await store.delete(third.id, USER);
    await store.update(second.id, { projectId: beta }, USER);
    expect((await store.create({ title: "4", projectId: alpha }, USER)).key).toBe("ALP-4");
  });
});

describe("keys", () => {
  it("resolves current keys, refuses malformed ones and finds nothing for unknown ones", async () => {
    const { store, inbox } = await temp.board();
    const note = await store.create({ title: "n", kind: "note", projectId: inbox }, USER);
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

describe("changing a project's key", () => {
  it("keeps the old key reserved and finding the project's items", async () => {
    const { store, alpha } = await temp.board();
    const task = await store.create({ title: "First", projectId: alpha }, USER);
    const note = await store.create({ title: "Idea", projectId: alpha, kind: "note" }, USER);

    const renamed = await store.setProjectKey(alpha, "new");
    expect(renamed.key).toBe("NEW");
    expect(renamed.formerKeys).toEqual(["ALP"]);
    expect((await store.resolve("NEW-1"))?.id).toBe(task.id);
    expect((await store.resolve("ALP-1"))?.id).toBe(task.id);
    expect((await store.resolve("ALP-n1"))?.id).toBe(note.id);

    const back = await store.setProjectKey(alpha, "ALP");
    expect(back.key).toBe("ALP");
    expect(back.formerKeys).toEqual(["NEW"]);
  });

  it("refuses a key another project uses or used, and an invalid key", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.create({ title: "A", projectId: alpha }, USER);
    await store.create({ title: "B", projectId: beta }, USER);
    await expect(store.setProjectKey(beta, "ALP")).rejects.toThrow(/already used by another project/);
    await store.setProjectKey(alpha, "AX");
    await expect(store.setProjectKey(beta, "ALP")).rejects.toThrow(/already used by another project/);
    await expect(store.setProjectKey(beta, "T")).rejects.toThrow(/already used by another project/);
    for (const text of ["1AB", "A-B", "ABCDEFGHIJK", ""]) {
      await expect(store.setProjectKey(beta, text)).rejects.toThrow(/is not a valid key/);
    }
  });
});

describe("moving an item to another project", () => {
  it("gives it a number there while its old keys keep finding it, also after a key rename", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    await store.create({ title: "b", projectId: beta }, USER);
    const task = await store.create({ title: "moving", projectId: alpha }, USER);
    const moved = await store.update(task.id, { projectId: beta }, USER);
    expect(moved.key).toBe("BET-2");
    expect(moved.formerKeys).toEqual(["ALP-1"]);
    expect(moved.projectName).toBe("beta");
    // The move's event names both projects as they were called then.
    const [move] = await store.history(task.id);
    expect(move?.changes).toEqual({
      projectId: { old: alpha, new: beta },
      projectName: { old: "alpha", new: "beta" },
      number: { old: 1, new: 2 },
    });
    await store.renameProject(beta, "beta renamed");
    expect((await store.get(task.id))?.projectName).toBe("beta renamed");
    const [stillTheMove] = await store.history(task.id);
    expect(stillTheMove && describeEvent(stillTheMove, () => null)).toBe("moved from alpha to beta");

    await store.setProjectKey(alpha, "AX");
    for (const key of ["ALP-1", "AX-1", "BET-2"]) expect((await store.resolve(key))?.id).toBe(task.id);

    const note = await store.create({ title: "n", projectId: alpha, kind: "note" }, USER);
    const movedNote = await store.update(note.id, { projectId: inbox }, USER);
    expect(movedNote.key).toBe("T-n1");
    expect((await store.resolve("ALP-n1"))?.id).toBe(note.id);
    // A note's move leaves the task series alone.
    expect((await store.projects()).find((project) => project.id === inbox)?.next).toBe(1);
  });
});

describe("claiming", () => {
  it("is idempotent for the holder and refused for another session unless taken over", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "work", projectId: inbox }, USER);
    const { task: claimed } = await store.claim("T-1", session("a1"), false, agent("a1"), null);
    expect(claimed.status).toBe("in_progress");
    expect(claimed.assignee).toEqual(session("a1"));
    const events = (await store.history(task.id)).length;

    await store.claim("T-1", session("a1"), false, agent("a1"), null);
    expect(await store.history(task.id)).toHaveLength(events);

    await expect(store.claim("T-1", session("a2"), false, agent("a2"), null)).rejects.toBeInstanceOf(HeldError);
    await expect(store.assign(task.id, session("a2"), false, agent("a2"))).rejects.toBeInstanceOf(HeldError);
    expect((await store.claim("T-1", session("a2"), true, agent("a2"), null)).task.assignee?.agentId).toBe("a2");
  });

  it("keeps a note's status", async () => {
    const { store, inbox } = await temp.board();
    await store.create({ title: "idea", kind: "note", projectId: inbox }, USER);
    expect((await store.claim("T-n1", session("a1"), false, agent("a1"), null)).task.status).toBe("open");
  });

  it("refuses unknown and malformed keys", async () => {
    const { store } = await temp.board();
    await expect(store.claim("T-9", session("a1"), false, agent("a1"), null)).rejects.toBeInstanceOf(UnknownKeyError);
    await expect(store.claim("t-9", session("a1"), false, agent("a1"), null)).rejects.toThrow(/is not a key/);
  });

  it("lets exactly one of two simultaneous claims through, across connections", async () => {
    const { store: first, inbox } = await temp.board();
    await first.create({ title: "contested", projectId: inbox }, USER);
    const second = temp.open();
    const results = await Promise.allSettled([
      first.claim("T-1", session("a1"), false, agent("a1"), null),
      second.claim("T-1", session("a2"), false, agent("a2"), null),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toBeInstanceOf(HeldError);
  });
});

describe("sessions ending and continuing", () => {
  it("releases an archived session's items without changing their place in the order", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "held", projectId: inbox }, USER);
    const held = await store.assign(task.id, session("a1"), false, USER);
    await store.release("a1");
    const released = await store.get(task.id);
    expect(released?.assignee).toBeNull();
    expect(released?.releasedFrom).toBe("a1");
    expect(released?.updatedAt).toBe(held.updatedAt);
    expect((await store.history(task.id))[0]).toMatchObject({ type: "released", actor: SYSTEM });
  });

  it("hands a session's items to its successor, before or after the session was archived", async () => {
    const { store, inbox } = await temp.board();
    const early = await store.create({ title: "inherited before release", projectId: inbox }, USER);
    const late = await store.create({ title: "inherited after release", projectId: inbox }, USER);
    const other = await store.create({ title: "someone else's", projectId: inbox }, USER);
    await store.assign(early.id, session("old1"), false, USER);
    await store.assign(late.id, session("old2"), false, USER);
    await store.assign(other.id, session("x"), false, USER);

    expect(await store.inherit("old1", session("new1"), null)).toBe(1);
    await store.release("old1");
    expect((await store.get(early.id))?.assignee?.agentId).toBe("new1");

    await store.release("old2");
    expect(await store.inherit("old2", session("new2"), null)).toBe(1);
    expect((await store.get(late.id))?.assignee?.agentId).toBe("new2");
    expect((await store.get(late.id))?.releasedFrom).toBeNull();
    expect((await store.get(other.id))?.assignee?.agentId).toBe("x");
  });
});

describe("history", () => {
  it("records type, actor and old and new values, and nothing for a change that changes nothing", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "before", projectId: inbox }, USER);
    await store.update(task.id, { title: "after", status: "todo" }, agent("a1", "Agent"));
    await store.update(task.id, { title: "after" }, USER);
    const [updated, created, ...rest] = await store.history(task.id);
    expect(rest).toEqual([]);
    expect(created).toMatchObject({ type: "created", actor: USER, changes: {} });
    expect(updated).toMatchObject({
      type: "updated",
      actor: { kind: "agent", agentId: "a1", title: "Agent" },
      changes: { title: { old: "before", new: "after" }, status: { old: "backlog", new: "todo" } },
    });
  });

  it("still reads an `undone` event from an older database", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "after", projectId: inbox }, USER);
    const [created] = await store.history(task.id);
    const changes = JSON.stringify({ title: { old: "after", new: "before" } });
    temp
      .sqlite()
      .prepare("INSERT INTO events (item_id, at, actor, type, changes, undoes) VALUES (?, ?, 'user', 'undone', ?, ?)")
      .run(task.id, "2026-01-02T03:04:05.000Z", changes, created?.id ?? null);

    const [undone] = await store.history(task.id);
    expect(undone).toMatchObject({ type: "undone", actor: USER, changes: { title: { old: "after", new: "before" } } });
    expect(undone && describeEvent(undone, () => null)).toBe('undo: title "after" → "before"');
  });

  it("refuses the history of an unknown item", async () => {
    await expect(temp.open().history(99)).rejects.toThrow(/does not exist/);
  });
});

describe("another connection", () => {
  it("sees a hand edit at the next read", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "typed", projectId: inbox }, USER);
    temp.sqlite().prepare("UPDATE items SET title = ? WHERE id = ?").run("edited by hand", task.id);
    expect((await store.get(task.id))?.title).toBe("edited by hand");
  });
});

describe("change notifications", () => {
  it("push the board after a change and not after a change that changes nothing", async () => {
    const { store, inbox } = await temp.board();
    const pushed: number[] = [];
    store.onChange((snapshot) => pushed.push(snapshot.tasks.length));
    const task = await store.create({ title: "x", projectId: inbox }, USER);
    await store.update(task.id, { title: "x" }, USER);
    expect(pushed).toEqual([1]);
  });
});
