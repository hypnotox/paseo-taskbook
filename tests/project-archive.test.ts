import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArchivedProjectError, type Snapshot } from "../server/store.ts";
import { searchAttachments } from "../shared/attach.ts";
import type { TaskProjectId } from "../shared/projects.ts";
import { describeEvent, USER } from "../shared/tasks.ts";
import { paseoId, session, tempStores } from "./helpers.ts";

const temp = tempStores();
const DAY = 24 * 60 * 60 * 1000;

/** Each item of the project with whether it is archived itself, read around the store. */
const itemStates = (projectId: TaskProjectId) =>
  temp
    .sqlite()
    .prepare("SELECT title, archived_at IS NOT NULL AS archived FROM items WHERE board_id = ? ORDER BY id")
    .all(projectId)
    .map((row) => [row.title, row.archived]);

const eventCount = () => Number(temp.sqlite().prepare("SELECT count(*) AS n FROM events").get()?.n);

describe("archiving a project", () => {
  it("is a state of the project: its items keep their own archive state, and Restore brings back what was on the board", async () => {
    const { store, alpha, beta } = await temp.board();
    const open = await store.create({ title: "open", projectId: alpha }, USER);
    const done = await store.create({ title: "done", status: "done", projectId: alpha }, USER);
    await store.create({ title: "elsewhere", projectId: beta }, USER);
    await store.archive(new Date(Date.now() + 15 * DAY), 14);
    const states = [
      ["open", 0],
      ["done", 1],
    ];
    expect(itemStates(alpha)).toEqual(states);
    const events = eventCount();

    const archived = await store.archiveProject(alpha, USER);
    expect(archived).toMatchObject({ id: alpha, name: "alpha", key: "ALP" });
    expect(archived.archivedAt).not.toBeNull();
    expect(itemStates(alpha)).toEqual(states);
    // Nothing was held, so no item got an event.
    expect(eventCount()).toBe(events);
    expect((await store.snapshot()).tasks.map((item) => item.title)).toEqual(["elsewhere"]);

    const restored = await store.restoreProject(alpha);
    expect(restored.archivedAt).toBeNull();
    expect(itemStates(alpha)).toEqual(states);
    expect(eventCount()).toBe(events);
    expect((await store.snapshot()).tasks.map((item) => item.title).sort()).toEqual(["elsewhere", "open"]);
    expect((await store.get(open.id))?.updatedAt).toBe(open.updatedAt);
    expect((await store.get(done.id))?.archivedAt).not.toBeNull();
  });

  it("is refused for an archived project, as Restore is for one that is not, and for no project", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.archiveProject(alpha, USER);
    await expect(store.archiveProject(alpha, USER)).rejects.toThrow(/alpha is archived already/);
    await expect(store.restoreProject(beta)).rejects.toThrow(/beta is not archived/);
    const unknown = paseoId("prj_a") as unknown as TaskProjectId;
    await expect(store.archiveProject(unknown, USER)).rejects.toThrow(/does not exist/);
    await expect(store.restoreProject(unknown)).rejects.toThrow(/does not exist/);
  });

  it("releases every item a session holds in it, which no successor inherits, in the one change that archives it", async () => {
    const { store, alpha, beta } = await temp.board();
    const held = await store.create({ title: "held", projectId: alpha }, USER);
    const released = await store.create({ title: "held by an archived session", projectId: alpha }, USER);
    const elsewhere = await store.create({ title: "held elsewhere", projectId: beta }, USER);
    const assigned = await store.assign(held.id, session("a1"), false, USER);
    await store.assign(elsewhere.id, session("a1"), false, USER);
    await store.assign(released.id, session("a0"), false, USER);
    await store.release("a0");
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));

    await store.archiveProject(alpha, USER);
    expect(pushed).toHaveLength(1);
    const holders = () =>
      temp.sqlite().prepare("SELECT assignee_agent_id, released_from FROM items WHERE board_id = ? ORDER BY id").all(alpha);
    const nobody = { assignee_agent_id: null, released_from: null };
    expect(holders()).toEqual([nobody, nobody]);

    // The successors of both sessions get only what their predecessors held in other projects.
    expect(await store.inherit("a1", session("a2"))).toBe(1);
    expect(await store.inherit("a0", session("a3"))).toBe(0);
    expect((await store.get(elsewhere.id))?.assignee?.agentId).toBe("a2");
    await store.restoreProject(alpha);
    expect(await store.inherit("a1", session("a4"))).toBe(0);
    expect(holders()).toEqual([nobody, nobody]);

    const after = await store.get(held.id);
    expect(after?.updatedAt).toBe(assigned.updatedAt);
    const [event] = await store.history(held.id);
    expect(event).toMatchObject({ type: "released", actor: USER, changes: { assignee: { old: session("a1"), new: null } } });
    if (event) expect(describeEvent(event, () => null)).toBe("released: its project was archived");
    // A session's own archive still reads as before.
    const [sessionEvent] = (await store.history(released.id)).filter((candidate) => candidate.changes.releasedFrom?.new === "a0");
    if (!sessionEvent) throw new Error("no release by the session");
    expect(describeEvent(sessionEvent, () => null)).toBe("released: its session was archived");
  });

  it("keeps the project's name and keys taken", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.setProjectKey(alpha, "AX");
    await store.archiveProject(alpha, USER);
    await expect(store.createProject({ name: " ALPHA " })).rejects.toThrow(/already named/);
    await expect(store.renameProject(beta, "Alpha")).rejects.toThrow(/already named/);
    for (const key of ["AX", "ALP"]) {
      await expect(store.createProject({ name: "other", key })).rejects.toThrow(/already used/);
      await expect(store.setProjectKey(beta, key)).rejects.toThrow(/already used/);
    }
    // A suggested key avoids them too.
    expect((await store.createProject({ name: "alpine" })).key).toBe("ALP2");
  });

  it("keeps the project's links, and a link moved away while it was archived stays away after Restore", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.linkProject(alpha, paseoId("prj_x"));
    const archived = await store.archiveProject(alpha, USER);
    expect(archived.links.map((link) => link.paseoProjectId)).toEqual(["prj_a", "prj_x"]);

    const taker = await store.linkProject(beta, paseoId("prj_a"));
    expect(taker.links.map((link) => link.paseoProjectId).sort()).toEqual(["prj_a", "prj_b"]);
    const restored = await store.restoreProject(alpha);
    expect(restored.links.map((link) => link.paseoProjectId)).toEqual(["prj_x"]);
    expect((await store.projects()).find((project) => project.id === beta)?.links).toHaveLength(2);
  });

  it("takes no new link while it is archived, which would leave that folder's sessions without a project", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.archiveProject(alpha, USER);
    await expect(store.linkProject(alpha, paseoId("prj_b"))).rejects.toBeInstanceOf(ArchivedProjectError);
    expect((await store.projects()).find((project) => project.id === beta)?.links.map((link) => link.paseoProjectId)).toEqual(["prj_b"]);
  });
});

describe("an archived project's items", () => {
  it("refuse every change until the project is restored, for the apps as for agents, with nothing written", async () => {
    const { store, alpha, beta } = await temp.board();
    const inside = await store.create({ title: "inside", projectId: alpha }, USER);
    const done = await store.create({ title: "done inside", status: "done", projectId: alpha }, USER);
    const outside = await store.create({ title: "outside", projectId: beta }, USER);
    const file = join(temp.dir, "shot.png");
    writeFileSync(file, "png");
    const attachment = await store.attachFile(inside.id, file, "before.png", USER);
    await store.archive(new Date(Date.now() + 15 * DAY), 14);
    await store.archiveProject(alpha, USER);
    const events = eventCount();

    const changes: [string, () => Promise<unknown>][] = [
      ["create in it", () => store.create({ title: "new", projectId: alpha }, USER)],
      ["move into it", () => store.update(outside.id, { projectId: alpha }, USER)],
      ["update", () => store.update(inside.id, { title: "renamed" }, USER)],
      ["move out of it", () => store.update(inside.id, { projectId: beta }, USER)],
      ["assign", () => store.assign(inside.id, session("a1"), false, USER)],
      ["unassign", () => store.assign(inside.id, null, false, USER)],
      ["claim", () => store.claim("ALP-1", session("a1"), true, USER, null)],
      ["attach", () => store.attachFile(inside.id, file, "after.png", USER)],
      ["detach", () => store.detach(inside.id, attachment.id, USER)],
      ["delete", () => store.delete(inside.id, USER)],
      ["restore an item", () => store.restore(done.id, USER)],
    ];
    for (const [what, change] of changes) {
      const refusal = await change().then(
        () => null,
        (err: unknown) => err,
      );
      expect([what, refusal instanceof ArchivedProjectError && refusal.project.id]).toEqual([what, alpha]);
      expect((refusal as Error).message).toMatch(/alpha.*the user can restore/);
    }
    // An item is named by its key, a project that was named itself by its name.
    await expect(store.update(inside.id, { title: "renamed" }, USER)).rejects.toThrow(
      "ALP-1 is in the archived project alpha; the user can restore the project in the Paseo app.",
    );
    await expect(store.create({ title: "new", projectId: alpha }, USER)).rejects.toThrow(
      "The project alpha is archived; the user can restore it in the Paseo app.",
    );
    expect(eventCount()).toBe(events);
    expect(temp.sqlite().prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(3);

    await store.restoreProject(alpha);
    for (const [, change] of changes) await change();
    expect((await store.snapshot()).tasks.map((item) => item.title).sort()).toEqual(["done inside", "new", "outside"]);
  });

  it("are skipped by the automatic archive, which resumes after Restore", async () => {
    const { store, alpha, beta } = await temp.board();
    const inside = await store.create({ title: "done inside", status: "done", projectId: alpha }, USER);
    const outside = await store.create({ title: "done outside", status: "done", projectId: beta }, USER);
    await store.archiveProject(alpha, USER);
    const later = new Date(Date.now() + 15 * DAY);
    expect((await store.archive(later, 14)).map((item) => item.id)).toEqual([outside.id]);
    expect(itemStates(alpha)).toEqual([["done inside", 0]]);

    await store.restoreProject(alpha);
    expect((await store.archive(later, 14)).map((item) => item.id)).toEqual([inside.id]);
  });

  it("are left out of the board that is pushed, which still has the project and counts its items", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.create({ title: "open", projectId: alpha }, USER);
    await store.create({ title: "note", kind: "note", projectId: alpha }, USER);
    await store.create({ title: "done", status: "done", projectId: alpha }, USER);
    await store.create({ title: "elsewhere", projectId: beta }, USER);
    await store.archive(new Date(Date.now() + 15 * DAY), 14);
    expect((await store.snapshot()).archivedProjects).toEqual([]);

    await store.archiveProject(alpha, USER);
    const snapshot = await store.snapshot();
    expect(snapshot.tasks.map((item) => item.title)).toEqual(["elsewhere"]);
    expect(snapshot.projects.map((project) => [project.name, project.archivedAt !== null])).toEqual([
      ["alpha", true],
      ["beta", false],
      ["gamma", false],
      ["inbox", false],
    ]);
    expect(snapshot.archivedProjects).toEqual([{ projectId: alpha, onBoard: 2, archived: 1 }]);
    expect(searchAttachments(snapshot, "").items.map((item) => item.title)).toEqual(["elsewhere"]);
    expect(searchAttachments(snapshot, "ALP-1").items).toEqual([]);
  });

  it("are left out of the archive page, the agents' list and what an item relates to", async () => {
    const { store, alpha, beta } = await temp.board();
    const target = await store.create({ title: "produced", status: "done", projectId: alpha }, USER);
    await store.create({ title: "done elsewhere", status: "done", projectId: beta }, USER);
    const note = await store.create({ title: "idea", kind: "note", projectId: beta }, USER);
    await store.update(note.id, { produced: [target.id] }, USER);
    await store.archive(new Date(Date.now() + 15 * DAY), 14);
    expect((await store.related(note.id)).map((item) => item.title)).toEqual(["produced"]);

    await store.archiveProject(alpha, USER);
    const page = await store.archived({ query: "", projectId: null, offset: 0, limit: 10 });
    expect([page.items.map((item) => item.title), page.total, page.projectIds]).toEqual([["done elsewhere"], 1, [beta]]);
    expect((await store.archived({ query: "", projectId: alpha, offset: 0, limit: 10 })).total).toBe(0);
    expect((await store.list()).map((item) => item.title).sort()).toEqual(["done elsewhere", "idea"]);
    expect(await store.related(note.id)).toEqual([]);
    // The note keeps its link, which shows again after Restore.
    expect((await store.get(note.id))?.produced).toEqual([target.id]);
    await store.restoreProject(alpha);
    expect((await store.related(note.id)).map((item) => item.title)).toEqual(["produced"]);
  });

  it("are not read by id or key: a key is answered with the project's name", async () => {
    const { store, alpha, beta } = await temp.board();
    const inside = await store.create({ title: "inside", projectId: alpha }, USER);
    const movedOut = await store.create({ title: "moved out", projectId: alpha }, USER);
    const movedIn = await store.create({ title: "moved in", projectId: beta }, USER);
    await store.update(movedOut.id, { projectId: beta }, USER);
    await store.update(movedIn.id, { projectId: alpha }, USER);
    await store.archiveProject(alpha, USER);

    expect(await store.get(inside.id)).toBeNull();
    await expect(store.resolve("ALP-1")).rejects.toThrow(
      "ALP-1 is in the archived project alpha; the user can restore the project in the Paseo app.",
    );
    // The item's own project decides, not the key it is named by.
    expect((await store.resolve("ALP-2"))?.key).toBe("BET-2");
    await expect(store.resolve("BET-1")).rejects.toThrow(/^BET-1 is in the archived project alpha;/);
    expect(await store.resolve("ALP-9")).toBeNull();
  });
});
