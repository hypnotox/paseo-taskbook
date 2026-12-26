import { describe, expect, it } from "vitest";
import { defaultBoard, effectiveAccess, OWN_ONLY, projectOfPaseo } from "../shared/projects.ts";
import { USER } from "../shared/tasks.ts";
import { createFor, link, paseoId, session, tempStores } from "./helpers.ts";

const temp = tempStores();
const a = paseoId("prj_a");
const release = { actor: USER, places: new Map([["a1", { kind: "folder" as const, paseoProjectId: a }]]) };
describe("project boards and meta boards", () => {
  it("keeps overlapping associations independent from the creation preference and access overrides", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    const meta = await createFor(store, { name: "Plugins", kind: "meta", paseoProjectId: a });
    expect(meta.kind).toBe("meta");
    await link(store, meta.id, "prj_b");
    await link(store, inbox, "prj_a");
    await expect(createFor(store, { name: "Duplicate", paseoProjectId: a })).rejects.toThrow(/already/);
    await expect(store.createProject({ name: "Missing", kind: "project" })).rejects.toThrow(/Paseo/);
    await expect(store.setDefaultBoard(a, beta)).rejects.toThrow();
    const projects = await store.projects();
    const own = projectOfPaseo(projects, a);
    expect(defaultBoard(projects, own)?.id).toBe(alpha);
    expect(effectiveAccess("default", own, projects)).toEqual({ all: false, added: expect.arrayContaining([inbox, meta.id]) });
    await store.setDefaultBoard(a, meta.id);
    const fresh = await store.projects();
    expect(defaultBoard(fresh, projectOfPaseo(fresh, a))?.id).toBe(meta.id);
    expect(effectiveAccess(OWN_ONLY, projectOfPaseo(fresh, a), fresh)).toEqual(OWN_ONLY);
    expect(effectiveAccess("default", projectOfPaseo(fresh, a), fresh)).toEqual({ all: false, added: expect.not.arrayContaining([beta]) });
    await store.setDefaultBoard(a, null);
    expect(defaultBoard(await store.projects(), own)?.id).toBe(alpha);
  });

  it("allows only direct children and previews detaching and releasing without changing ownership", async () => {
    const { store, alpha, beta, gamma, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    const epic = await store.create({ title: "Launch", projectId: inbox, kind: "epic" }, USER);
    const child = { title: "Prepare", parentId: epic.id };
    await expect(store.create({ ...child, projectId: gamma }, USER)).rejects.toThrow();
    const first = await store.create({ ...child, projectId: alpha, status: "done" }, USER);
    await store.archiveItem(first.id, USER);
    const second = await store.create({ ...child, projectId: beta }, USER);
    expect((await store.get(epic.id))?.progress).toEqual({ done: 1, total: 2 });
    await store.assign(epic.id, session("a1"), false, USER);
    const preview = await store.unlinkProjectReleasing(inbox, a, { ...release, dryRun: true });
    expect(preview.detached).toEqual([{ key: first.key, epic: epic.key }]);
    expect(preview.released.map((t) => t.key)).toEqual([epic.key]);
    expect((await store.get(first.id))?.parentId).toBe(epic.id);
    await expect(store.unlinkProjectReleasing(inbox, a, release)).rejects.toThrow(/Preview/);
    expect((await store.get(first.id))?.parentId).toBe(epic.id);
    await store.unlinkProjectReleasing(inbox, a, { ...release, confirmed: preview.detached ?? [] });
    expect(await store.get(first.id)).toMatchObject({ parentId: null, projectId: alpha, key: first.key, archivedAt: expect.any(String) });
    expect(await store.get(second.id)).toMatchObject({ parentId: epic.id });
    expect(await store.get(epic.id)).toMatchObject({ assignee: null, progress: { done: 0, total: 1 } });
  });
});

it("retains only eligible parent relationships on task and epic moves and folder replacements", async () => {
  const { store, alpha, beta, inbox } = await temp.board();
  await link(store, inbox, "prj_a");
  await link(store, inbox, "prj_b");
  const second = await createFor(store, { name: "Other", kind: "meta", paseoProjectId: a });
  const epic = await store.create({ title: "Shared", kind: "epic", projectId: inbox }, USER);
  const local = await store.create({ title: "Local", parentId: epic.id, projectId: inbox }, USER);
  const remote = await store.create({ title: "Remote", parentId: epic.id, projectId: beta }, USER);
  expect(await store.update(local.id, { projectId: alpha }, USER)).toMatchObject({ parentId: epic.id });
  await store.update(epic.id, { projectId: second.id }, USER);
  expect((await store.get(local.id))?.parentId).toBe(epic.id);
  expect((await store.get(remote.id))?.parentId).toBeNull();
  const preview = await store.linkProjectReleasing(alpha, paseoId("new"), { ...release, dryRun: true });
  expect(preview.detached).toEqual([{ key: "ALP-1", epic: "OTH-1" }]);
  await store.linkProjectReleasing(alpha, paseoId("new"), { ...release, confirmed: preview.detached ?? [] });
  expect((await store.get(local.id))?.parentId).toBeNull();
});

it("keeps a shared epic when a board is archived without leaking child keys or counting that board", async () => {
  const { store, alpha, inbox } = await temp.board();
  await link(store, inbox, "prj_a");
  const epic = await store.create({ title: "Shared", projectId: inbox, kind: "epic" }, USER);
  const task = await store.create({ title: "Local", projectId: alpha, parentId: epic.id }, USER);
  await store.archiveProject(alpha, USER);
  expect((await store.get(epic.id))?.progress).toEqual({ done: 0, total: 0 });
  await expect(store.update(epic.id, { kind: "task" }, USER)).rejects.toThrow(/archived board/);
  await store.restoreProject(alpha);
  expect((await store.get(task.id))?.parentId).toBe(epic.id);
  expect((await store.get(epic.id))?.progress).toEqual({ done: 0, total: 1 });
  await store.archiveProject(inbox, USER);
  await expect(store.create({ title: "Stale draft", projectId: alpha, parentId: epic.id }, USER)).rejects.toThrow(/archived/);
  const another = await store.create({ title: "Another", projectId: alpha }, USER);
  await expect(store.update(another.id, { parentId: epic.id }, USER)).rejects.toThrow(/archived/);
  expect(await store.update(task.id, { title: "Changed" }, USER)).toMatchObject({ parentId: epic.id });
});

it("refuses to materialize incomplete folder access on an uncertain claim, even with no extra grants", async () => {
  const { store, inbox, beta } = await temp.board();
  await link(store, inbox, "prj_a");
  const task = await store.create({ title: "Ticket", projectId: beta }, USER);
  await expect(store.claim(task.key, session("a1"), false, USER, null)).rejects.toThrow(/verify/);
  expect((await store.access("a1")).access).toBe("default");
  expect((await store.get(task.id))?.assignee).toBeNull();
  await store.claim(task.key, session("a1"), false, USER, { kind: "folder", paseoProjectId: a });
  expect((await store.access("a1")).access).toEqual({ all: false, added: [inbox, beta] });
});
