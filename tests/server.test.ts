import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginServerContext, PluginServerContribution } from "@getpaseo/plugin/server";
import { PREDECESSOR_KEY } from "paseo-plugin-core/contracts/continuity";
import { connectRuntime } from "paseo-plugin-core/runtime";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attachSearchRpc } from "../shared/attach.ts";
import { removeAttachmentRpc, uploadBeginRpc, uploadChunkRpc, uploadFinishRpc } from "../shared/attachments.ts";
import type { PaseoProject, Project } from "../shared/projects.ts";
import {
  type ArchivedProjectCounts,
  type Assignee,
  archivedTasksRpc,
  archiveProjectRpc,
  archiveTaskRpc,
  assignTaskRpc,
  bulkTasksRpc,
  claimTaskRpc,
  createProjectRpc,
  createTaskRpc,
  deleteTaskRpc,
  draftGetRpc,
  draftPutRpc,
  getTaskRpc,
  type ItemChange,
  linkProjectRpc,
  type ProjectChange,
  paseoProjectsRpc,
  previewReleaseRpc,
  type ReleasedItem,
  relatedTasksRpc,
  releaseNotice,
  renameProjectRpc,
  resolveTaskRpc,
  restoreProjectRpc,
  restoreTaskRpc,
  setAccessRpc,
  setDefaultBoardRpc,
  setProjectDefaultAccessRpc,
  setProjectKeyRpc,
  type Task,
  type TaskEvent,
  taskHistoryRpc,
  unlinkProjectRpc,
  updateTaskRpc,
  watchTasks,
} from "../shared/tasks.ts";
import { type FakeSession, fakePaseo, inbox, toolContext } from "./helpers.ts";

/*
 * Runs the real `index.server.ts` against a stand-in for Paseo's server API. The plugin takes its
 * data directory from XDG_DATA_HOME when the module loads, so the variable points at a temporary
 * directory before the import, and every test starts the plugin afresh on a new database there.
 */

const dataHome = mkdtempSync(join(tmpdir(), "taskbook-server-test-"));
const dataDir = join(dataHome, "paseo-taskbook");
let contribute: PluginServerContribution;

beforeAll(async () => {
  vi.stubEnv("XDG_DATA_HOME", dataHome);
  vi.stubEnv("HOME", dataHome);
  vi.stubEnv("USERPROFILE", dataHome);
  contribute = (await import("../index.server.ts")).default;
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dataHome, { recursive: true, force: true });
});

let stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops) await stop();
  stops = [];
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Settings =
  { status: "ready"; values: { archiveAfterDays: number }; revision: string } | { status: "invalid"; error: string; revision: string };
type Contract = { name: string; input: { parse(input: unknown): unknown } };
/** The board as pushed to an app. */
type Pushed = { projects: Project[]; tasks: Task[]; archivedProjects: ArchivedProjectCounts[]; sessionAccess: Record<string, unknown> };
type Handler = (input: unknown, context: unknown) => unknown;

/** Starts the plugin with these settings and stand-in for Paseo; returns its handlers and hooks and the settings it registered. */
function start(settings: Settings, paseo = fakePaseo()) {
  const plugins = {
    "hypnotox-taskbook": { path: process.cwd() },
    "hypnotox-probe": { path: join(dataHome, "probe") },
  };
  Object.assign(paseo, {
    hosts: { list: async () => ({ self: { serverId: "taskbook-test" } }) },
    config: { get: async () => ({ config: { plugins } }) },
  });
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Set<Handler>>();
  const hooks = {
    get(name: string): Handler | undefined {
      const active = listeners.get(name);
      if (!active?.size) return;
      return async (input, context) => {
        let result: unknown;
        for (const handler of active) {
          const next = await handler(input, context);
          if (next !== undefined) result = next;
        }
        return result;
      };
    },
  };
  const registered: { definition: unknown; listener: (() => unknown) | null; unsubscribed: boolean } = {
    definition: null,
    listener: null,
    unsubscribed: false,
  };
  let current = settings;
  const server = {
    handle: (contract: Contract, handler: Handler) => handlers.set(contract.name, handler),
    registerSettings: (definition: unknown) => {
      registered.definition = definition;
      return {
        read: async () => current,
        subscribe: (listener: () => unknown) => {
          registered.listener = listener;
          return () => {
            registered.unsubscribed = true;
          };
        },
      };
    },
    addHook: (name: string, handler: Handler) => {
      const active = listeners.get(name) ?? new Set<Handler>();
      active.add(handler);
      listeners.set(name, active);
      return () => active.delete(handler);
    },
  };
  const stop = contribute(server as unknown as PluginServerContext);
  stops.push(stop);
  const call = async <T = unknown>(contract: Contract, input: unknown): Promise<T> => {
    const handler = handlers.get(contract.name);
    if (!handler) throw new Error(`no handler for ${contract.name}`);
    return (await handler(contract.input.parse(input), { paseo })) as T;
  };
  const changeSettings = async (next: Settings) => {
    current = next;
    await registered.listener?.();
  };
  /** Creates the project `inbox` (key `T`, no link) through the apps' request, and returns its id. */
  const inbox = async () => (await call<ProjectChange>(createProjectRpc, { name: "inbox", key: "T" })).project.id;
  /** Subscribes as an app does; returns the snapshots pushed so far. */
  const watch = () => {
    const pushed: Pushed[] = [];
    const abort = new AbortController();
    stops.unshift(() => abort.abort());
    const handler = handlers.get(watchTasks.name);
    void handler?.({}, { push: (snapshot: Pushed) => pushed.push(snapshot), signal: abort.signal });
    return pushed;
  };
  return { call, hooks, registered, changeSettings, stop, paseo, inbox, watch };
}

const ready = (archiveAfterDays: number): Settings => ({ status: "ready", values: { archiveAfterDays }, revision: "1" });

/** Moves every event and change of the item `days` into the past, as if it had sat there that long. */
function age(id: number, days: number) {
  const db = new DatabaseSync(join(dataDir, "taskbook.db"));
  try {
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE events SET at = ? WHERE item_id = ?").run(at, id);
    db.prepare("UPDATE items SET updated_at = ?, created_at = ? WHERE id = ?").run(at, at, id);
  } finally {
    db.close();
  }
}

/** Lets the plugin's start-up work, which it does not await, finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the plugin's data directory", () => {
  it("is under XDG_DATA_HOME", async () => {
    const { call, inbox } = start(ready(0));
    await call(createTaskRpc, { title: "x", projectId: await inbox() });
    const db = new DatabaseSync(join(dataDir, "taskbook.db"), { readOnly: true });
    expect(db.prepare("SELECT title FROM items").all()).toEqual([{ title: "x" }]);
    db.close();
  });
});

describe("the archive setting", () => {
  it("is the host-scoped taskbook setting, 14 days by default", () => {
    const { registered } = start(ready(0));
    expect(registered.definition).toMatchObject({ id: "taskbook", scope: "host" });
    const { schema } = registered.definition as { schema: { parse(input: unknown): unknown } };
    expect(schema.parse({})).toEqual({ archiveAfterDays: 14 });
  });

  it("archives nothing at 0, archives after a change to 14, and stops listening when the plugin stops", async () => {
    const first = start(ready(0));
    const task = await first.call<Task>(createTaskRpc, { title: "old", status: "done", projectId: await first.inbox() });
    await first.stop();
    age(task.id, 30);

    const { call, changeSettings, registered, stop } = start(ready(0));
    await settle();
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.archivedAt).toBeNull();
    await changeSettings(ready(14));
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.archivedAt).not.toBeNull();
    await stop();
    expect(registered.unsubscribed).toBe(true);
  });

  it("falls back to 14 days with an error line when the settings are invalid", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = start(ready(0));
    const task = await first.call<Task>(createTaskRpc, { title: "old", status: "done", projectId: await first.inbox() });
    await first.stop();
    age(task.id, 15);

    const { call } = start({ status: "invalid", error: "bad", revision: "1" });
    await settle();
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.archivedAt).not.toBeNull();
    expect(errors).toHaveBeenCalledWith("taskbook:", expect.stringContaining("the settings are invalid (bad); archiving after 14 days"));
  });
});

describe("reading items for the apps", () => {
  it("resolves and gets archived items, and null for unknown keys and deleted ids", async () => {
    const first = start(ready(0));
    const inbox = await first.inbox();
    const { id: alpha } = (await first.call<ProjectChange>(createProjectRpc, { name: "alpha" })).project;
    const task = await first.call<Task>(createTaskRpc, { title: "old", status: "done", projectId: alpha });
    const gone = await first.call<Task>(createTaskRpc, { title: "gone", projectId: inbox });
    await first.call(deleteTaskRpc, { id: gone.id });
    await first.stop();
    age(task.id, 30);

    const { call } = start(ready(14));
    await settle();
    expect((await call<{ task: Task | null }>(resolveTaskRpc, { ref: task.key })).task?.archivedAt).not.toBeNull();
    expect((await call<{ task: Task | null }>(getTaskRpc, { id: task.id })).task?.id).toBe(task.id);
    expect((await call<{ task: Task | null }>(resolveTaskRpc, { ref: "XX-1" })).task).toBeNull();
    expect((await call<{ task: Task | null }>(getTaskRpc, { id: gone.id })).task).toBeNull();

    const page = await call<{ total: number; projectIds: unknown[] }>(archivedTasksRpc, {
      query: "nothing",
      projectId: inbox,
      offset: 0,
      limit: 10,
    });
    expect(page.total).toBe(0);
    expect(page.projectIds).toEqual([alpha]);
  });

  it("relates a task to its archived epic", async () => {
    const first = start(ready(0));
    const projectId = await first.inbox();
    const epic = await first.call<Task>(createTaskRpc, { title: "epic", kind: "epic", status: "done", projectId });
    const task = await first.call<Task>(createTaskRpc, { title: "task", parentId: epic.id, projectId });
    await first.stop();
    age(epic.id, 30);

    const { call } = start(ready(14));
    await settle();
    expect((await call<{ items: Task[] }>(relatedTasksRpc, { id: task.id })).items.map((item) => item.id)).toEqual([epic.id]);
    const search = await call<{ items: { subtitle: string }[] }>(attachSearchRpc, { query: task.key });
    expect(search.items[0]?.subtitle).toContain(`Epic ${epic.key}`);
  });
});

describe("requests from the apps", () => {
  it("answer /ptask with the reason it was refused", async () => {
    const { call, inbox } = start(ready(0));
    await call(createTaskRpc, { title: "held", projectId: await inbox() });
    const holder = { agentId: "a1", title: "first session" };
    expect(await call(claimTaskRpc, { ref: "T-1", assignee: holder, takeover: false })).toMatchObject({ ok: true });
    expect(await call(claimTaskRpc, { ref: "T-1", assignee: { agentId: "a2", title: null }, takeover: false })).toEqual({
      ok: false,
      reason: "held",
      message: "T-1 is assigned to “first session”. To take it over, run /ptask T-1 --take",
    });
    expect(await call(claimTaskRpc, { ref: "T-9", assignee: holder, takeover: false })).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("refuse an upload to a deleted item", async () => {
    const { call, inbox } = start(ready(0));
    const task = await call<Task>(createTaskRpc, { title: "t", projectId: await inbox() });
    await call(deleteTaskRpc, { id: task.id });
    await expect(call(uploadBeginRpc, { taskId: task.id, name: "f.png", mime: "image/png", size: 1 })).rejects.toThrow(/was deleted/);
  });

  it("restore an archived item as the user's change, and refuse one that is on the board", async () => {
    const first = start(ready(0));
    const task = await first.call<Task>(createTaskRpc, { title: "old", status: "done", projectId: await first.inbox() });
    await first.stop();
    age(task.id, 30);

    const { call, changeSettings } = start(ready(14));
    await settle();
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.archivedAt).not.toBeNull();
    const restored = await call<Task>(restoreTaskRpc, { id: task.id });
    expect([restored.status, restored.archivedAt]).toEqual(["done", null]);
    const { events } = await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: task.id });
    expect(events[0]).toMatchObject({ type: "restored", actor: { kind: "user" } });

    // The next check leaves it on the board: its days count from the restore.
    await changeSettings(ready(14));
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.archivedAt).toBeNull();
    await expect(call(restoreTaskRpc, { id: task.id })).rejects.toThrow(/is not archived/);
  });

  it("changes a selection atomically, recording only actual changes and pushing once per batch", async () => {
    const { call, inbox, watch } = start(ready(0));
    const projectId = await inbox();
    const task = await call<Task>(createTaskRpc, { title: "Label", projectId });
    const epic = await call<Task>(createTaskRpc, { title: "Shipping", kind: "epic", projectId });
    const note = await call<Task>(createTaskRpc, { title: "Idea", kind: "note", projectId });
    const history = async (id: number) => (await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id })).events;
    const ids = [task.id, epic.id, task.id];
    const action = { type: "status", status: "done" };
    const pushed = watch();
    await settle();
    const initial = pushed.length;
    await expect(call(bulkTasksRpc, { ids: [...ids, note.id], action })).rejects.toThrow(/not a status/);
    expect(await history(task.id)).toHaveLength(1);
    expect(await call(bulkTasksRpc, { ids, action })).toEqual({ changed: 2 });
    expect(await call(bulkTasksRpc, { ids, action })).toEqual({ changed: 0 });
    await settle();
    expect(pushed).toHaveLength(initial + 1);
    expect(pushed.at(-1)?.tasks.filter((item) => item.status === "done")).toHaveLength(2);
    expect(await history(epic.id)).toMatchObject([{ type: "updated", actor: { kind: "user" } }, { type: "created" }]);
    expect(await call(bulkTasksRpc, { ids: [note.id], action: { type: "status", status: "processed" } })).toEqual({ changed: 1 });
  });

  it("archives the full selection with the usual release and rejects stale selections", async () => {
    const { call, inbox } = start(ready(0));
    const projectId = await inbox();
    const make = (title: string) => call<Task>(createTaskRpc, { title, projectId });
    const first = await make("First");
    const second = await make("Second");
    const third = await make("Third");
    await call(setAccessRpc, { agentId: "a1", access: "all" });
    await call(assignTaskRpc, { id: first.id, assignee: { agentId: "a1", title: "session" } });
    const read = async (id: number) => (await call<{ task: Task }>(getTaskRpc, { id })).task;
    const before = await read(first.id);
    const action = { type: "archive" };
    expect(await call(bulkTasksRpc, { ids: [first.id, second.id], action })).toEqual({ changed: 2 });
    expect(await read(first.id)).toMatchObject({ assignee: null, releasedFrom: null, status: before.status, updatedAt: before.updatedAt });
    expect((await read(second.id)).archivedAt).not.toBeNull();
    const ids = [third.id, first.id];
    await expect(call(bulkTasksRpc, { ids, action })).rejects.toThrow(/archived/);
    await expect(call(bulkTasksRpc, { ids, action: { type: "status", status: "done" } })).rejects.toThrow(/archived/);
    expect(await read(third.id)).toEqual(third);
  });

  it("archive an item by hand as the user's change, refuse every change and take of it until Restore, and still delete it", async () => {
    const { call, inbox, watch } = start(ready(0));
    const pushed = watch();
    const task = await call<Task>(createTaskRpc, { title: "shelved", status: "todo", projectId: await inbox() });
    const holder = { agentId: "a1", title: "first session" };
    // The receiving session must reach the item's project, which is no session's own here.
    await call(setAccessRpc, { agentId: "a1", access: "all" });
    await call(assignTaskRpc, { id: task.id, assignee: holder });
    const upload = async () => {
      const { uploadId } = await call<{ uploadId: string }>(uploadBeginRpc, { taskId: task.id, name: "f.png", mime: "image/png", size: 3 });
      await call(uploadChunkRpc, { uploadId, seq: 0, data: Buffer.from("png").toString("base64") });
      return call<{ id: number }>(uploadFinishRpc, { uploadId, thumbnail: null });
    };
    const attachment = await upload();

    const archived = await call<Task>(archiveTaskRpc, { id: task.id });
    expect([archived.status, archived.assignee, archived.releasedFrom, archived.archivedAt !== null]).toEqual(["todo", null, null, true]);
    await settle();
    expect(pushed.at(-1)?.tasks).toEqual([]);
    const { events } = await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: task.id });
    expect(events[0]).toMatchObject({ type: "archived", actor: { kind: "user" } });
    const page = await call<{ items: Task[] }>(archivedTasksRpc, { query: "", projectId: null, offset: 0, limit: 10 });
    expect(page.items.map((item) => [item.key, item.status])).toEqual([["T-1", "todo"]]);

    const readOnly = "T-1 is archived and read-only until it is restored; the user can restore it in the Paseo app.";
    const refused: [string, () => Promise<unknown>][] = [
      ["a field", () => call(updateTaskRpc, { id: task.id, patch: { title: "renamed" } })],
      ["a status", () => call(updateTaskRpc, { id: task.id, patch: { status: "in_progress" } })],
      ["assign", () => call(assignTaskRpc, { id: task.id, assignee: holder })],
      ["unassign", () => call(assignTaskRpc, { id: task.id, assignee: null })],
      ["attach", upload],
      ["detach", () => call(removeAttachmentRpc, { taskId: task.id, attachmentId: attachment.id })],
    ];
    for (const [what, change] of refused)
      await expect(change().catch((err: Error) => [what, err.message])).resolves.toEqual([what, readOnly]);
    await expect(call(archiveTaskRpc, { id: task.id })).rejects.toThrow("T-1 is archived already.");
    // `/ptask T-1`: the answer is for the user, who can restore it.
    expect(await call(claimTaskRpc, { ref: "T-1", assignee: holder, takeover: true })).toEqual({
      ok: false,
      reason: "archived",
      message: "T-1 is archived. Restore it from its view, under Archived on the task board, to take it.",
    });
    const stored = (await call<{ task: Task }>(getTaskRpc, { id: task.id })).task;
    expect([stored.title, stored.status, stored.assignee, stored.attachments.length]).toEqual(["shelved", "todo", null, 1]);
    expect((await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: task.id })).events).toHaveLength(events.length);

    const restored = await call<Task>(restoreTaskRpc, { id: task.id });
    expect([restored.status, restored.archivedAt]).toEqual(["todo", null]);
    expect(await call(claimTaskRpc, { ref: "T-1", assignee: holder, takeover: false })).toMatchObject({ ok: true });
    await call(archiveTaskRpc, { id: task.id });
    expect(await call(deleteTaskRpc, { id: task.id })).toEqual({ deleted: true });
    expect((await call<{ task: Task | null }>(getTaskRpc, { id: task.id })).task).toBeNull();
  });

  it("record the user as the actor", async () => {
    const { call, inbox } = start(ready(0));
    const task = await call<Task>(createTaskRpc, { title: "t", projectId: await inbox() });
    const updated = (await call<ItemChange>(updateTaskRpc, { id: task.id, patch: { title: "u" } })).task;
    expect(updated.title).toBe("u");
  });
});

describe("projects, managed from the apps", () => {
  it("are created, renamed, re-keyed, linked and unlinked, and pushed with their links", async () => {
    const { call, watch } = start(ready(0));
    const pushed = watch();
    const shop = (await call<ProjectChange>(createProjectRpc, { name: " Web shop " })).project;
    expect(shop).toMatchObject({ name: "Web shop", key: "WS", formerKeys: [], next: 1, nextNote: 1, links: [] });
    expect(shop.id).toMatch(/^tp_[0-9a-f]+$/);

    expect((await call<Project>(renameProjectRpc, { id: shop.id, name: "Shop" })).name).toBe("Shop");
    expect(await call<Project>(setProjectKeyRpc, { id: shop.id, key: "shop" })).toMatchObject({ key: "SHOP", formerKeys: ["WS"] });

    // Linking reads Paseo's list, so the link has its folder's name and root path at once.
    const linked = (await call<ProjectChange>(linkProjectRpc, { id: shop.id, paseoProjectId: "prj_a" })).project;
    expect(linked.links).toEqual([{ paseoProjectId: "prj_a", name: "alpha", rootPath: "/work/alpha" }]);
    const other = (await call<ProjectChange>(createProjectRpc, { name: "Docs" })).project;
    const moved = (await call<ProjectChange>(linkProjectRpc, { id: other.id, paseoProjectId: "prj_a" })).project;
    expect(moved.links).toEqual([{ paseoProjectId: "prj_a", name: "alpha", rootPath: "/work/alpha" }]);

    await settle();
    expect(pushed.at(-1)?.projects.map((project) => [project.name, project.links.length])).toEqual([
      ["Docs", 1],
      ["Shop", 1],
    ]);
    expect((await call<ProjectChange>(unlinkProjectRpc, { id: other.id, paseoProjectId: "prj_a" })).project).toMatchObject({
      id: other.id,
      links: [],
    });
    await expect(call(unlinkProjectRpc, { id: other.id, paseoProjectId: "prj_a" })).rejects.toThrow(/not linked/);
  });

  it("are created and linked to a folder in one step, never pushed without the link", async () => {
    const { call, watch } = start(ready(0));
    const pushed = watch();
    const shop = (await call<ProjectChange>(createProjectRpc, { name: "alpha", paseoProjectId: "prj_a" })).project;
    // Paseo's list is read with the link in place, so it has its folder's name and root path at once.
    expect(shop).toMatchObject({ name: "alpha", key: "ALP", links: [{ paseoProjectId: "prj_a", name: "alpha", rootPath: "/work/alpha" }] });
    await settle();
    const withProject = pushed.filter((snapshot) => snapshot.projects.length > 0);
    expect(withProject.length).toBeGreaterThan(0);
    for (const snapshot of withProject) expect(snapshot.projects.map((project) => project.links.length)).toEqual([1]);

    await expect(call(createProjectRpc, { name: "other", paseoProjectId: "prj_a" })).rejects.toThrow(/already/);
    const second = (await call<ProjectChange>(createProjectRpc, { name: "alpha 2", kind: "meta", paseoProjectId: "prj_a" })).project;
    await call(setDefaultBoardRpc, { paseoProjectId: "prj_a", id: second.id });
    await settle();
    expect(pushed.at(-1)?.projects.map((board) => [board.name, board.links.length, board.links[0]?.isDefault])).toEqual([
      ["alpha", 1, undefined],
      ["alpha 2", 1, true],
    ]);
  });

  it("requires a fresh preview if the epic relationships change before unlink", async () => {
    const { call } = start(ready(0));
    const folder = { paseoProjectId: "prj_a" };
    const project = (await call<ProjectChange>(createProjectRpc, { name: "App", ...folder })).project;
    const meta = (await call<ProjectChange>(createProjectRpc, { name: "Launch", kind: "meta", ...folder })).project;
    const epic = await call<Task>(createTaskRpc, { kind: "epic", title: "Launch", projectId: meta.id });
    const add = () => call<Task>(createTaskRpc, { title: "One", projectId: project.id, parentId: epic.id });
    const first = await add();
    const unlink = { id: meta.id, ...folder };
    const preview = () => call<{ detached: ProjectChange["detached"] }>(previewReleaseRpc, { kind: "unlink", ...unlink });
    const { detached } = await preview();
    expect(detached).toEqual([{ key: first.key, epic: epic.key }]);
    const second = await add();
    await expect(call(unlinkProjectRpc, { ...unlink, detached })).rejects.toThrow(/Preview/);
    const fresh = await preview();
    expect(fresh.detached).toHaveLength(2);
    await call(unlinkProjectRpc, { ...unlink, detached: fresh.detached });
    for (const child of [first, second])
      expect(await call(getTaskRpc, { id: child.id })).toMatchObject({ task: { parentId: null, projectId: project.id } });
  });

  it("are not created when the link to the folder fails", async () => {
    const { call, watch } = start(ready(0));
    const pushed = watch();
    await call(paseoProjectsRpc, {});
    const db = new DatabaseSync(join(dataDir, "taskbook.db"));
    try {
      db.exec("CREATE TRIGGER refuse_links BEFORE INSERT ON board_links BEGIN SELECT RAISE(ABORT, 'link refused'); END");
    } finally {
      db.close();
    }
    await expect(call(createProjectRpc, { name: "half", paseoProjectId: "prj_a" })).rejects.toThrow(/link refused/);
    await expect(call(createProjectRpc, { name: "half", paseoProjectId: "" })).rejects.toThrow();
    await settle();
    expect(pushed.at(-1)).toMatchObject({ projects: [] });
  });

  it("are archived and restored: pushed with counts instead of items, and out of reach of the apps' requests until restored", async () => {
    const { call, watch, hooks, paseo } = start(ready(0));
    const pushed = watch();
    const shop = (await call<ProjectChange>(createProjectRpc, { name: "alpha", paseoProjectId: "prj_a" })).project;
    const other = (await call<ProjectChange>(createProjectRpc, { name: "other" })).project;
    const task = await call<Task>(createTaskRpc, { title: "inside", projectId: shop.id });
    await call(createTaskRpc, { title: "outside", projectId: other.id });
    const holder = { agentId: "a1", title: "first session" };
    expect(await call(claimTaskRpc, { ref: task.key, assignee: holder, takeover: false })).toMatchObject({ ok: true });

    const archived = (await call<ProjectChange>(archiveProjectRpc, { id: shop.id })).project;
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.links.map((link) => link.paseoProjectId)).toEqual(["prj_a"]);
    await settle();
    expect(pushed.at(-1)?.tasks.map((item) => item.title)).toEqual(["outside"]);
    expect(pushed.at(-1)?.projects.map((project) => [project.name, project.archivedAt !== null])).toEqual([
      ["alpha", true],
      ["other", false],
    ]);
    expect(pushed.at(-1)?.archivedProjects).toEqual([{ projectId: shop.id, onBoard: 1, archived: 0 }]);
    // The held item was released as the user's change.
    const { events } = await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: task.id });
    expect(events[0]).toMatchObject({ type: "released", actor: { kind: "user" } });

    expect(await call(claimTaskRpc, { ref: task.key, assignee: holder, takeover: true })).toEqual({
      ok: false,
      reason: "archived",
      message: "ALP-1 is in the archived project “alpha”. Restore the project in the task board's Projects view to take it.",
    });
    expect((await call<{ items: { title: string }[] }>(attachSearchRpc, { query: "" })).items.map((item) => item.title)).toEqual([
      "outside",
    ]);
    expect((await call<{ task: Task | null }>(getTaskRpc, { id: task.id })).task).toBeNull();
    await expect(call(resolveTaskRpc, { ref: task.key })).rejects.toThrow(/ALP-1 is in the archived project alpha/);
    await expect(call(createTaskRpc, { title: "x", projectId: shop.id })).rejects.toThrow(/The project alpha is archived/);
    await expect(call(updateTaskRpc, { id: task.id, patch: { title: "y" } })).rejects.toThrow(/ALP-1 is in the archived project alpha/);
    await expect(call(archiveProjectRpc, { id: shop.id })).rejects.toThrow(/archived already/);
    // A session opening in its folder is told what one without a project is told.
    // As Paseo sends it: the open request names its session and carries the session's metadata.
    const request = { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: null, agentId: "a1", metadata: {} };
    const opened = (await hooks.get("agent.open.before")?.({ request }, { paseo })) as { appendSystemPrompt: string[] };
    expect(opened.appendSystemPrompt[0]).toContain(
      "This session's folder has no task project now; task_projects reports the current state.",
    );

    const restored = await call<Project>(restoreProjectRpc, { id: shop.id });
    expect(restored).toMatchObject({ archivedAt: null, links: [{ paseoProjectId: "prj_a" }] });
    await settle();
    expect(pushed.at(-1)?.archivedProjects).toEqual([]);
    const back = pushed.at(-1)?.tasks.find((item) => item.id === task.id);
    expect([back?.title, back?.status, back?.assignee, back?.releasedFrom]).toEqual(["inside", "in_progress", null, null]);
    await expect(call(restoreProjectRpc, { id: shop.id })).rejects.toThrow(/is not archived/);
  });

  it("are listed apart from Paseo's projects, which are the folders to link", async () => {
    const { call } = start(ready(0));
    const { projects } = await call<{ projects: PaseoProject[] }>(paseoProjectsRpc, {});
    expect(projects).toEqual([
      { id: "prj_a", name: "alpha", rootPath: "/work/alpha" },
      { id: "prj_b", name: "beta", rootPath: "/work/beta" },
      { id: "prj_c", name: "gamma", rootPath: "/work/gamma" },
    ]);
  });

  it("are never created by a request that names one: an item, a move, a key, a link or a draft", async () => {
    const { call, inbox, watch } = start(ready(0));
    const pushed = watch();
    for (const projectId of ["prj_a", "global", "tp_000000000000"]) {
      await expect(call(createTaskRpc, { title: "x", projectId })).rejects.toThrow(/does not exist/);
      await expect(call(setProjectKeyRpc, { id: projectId, key: "NEW" })).rejects.toThrow(/does not exist/);
      await expect(call(renameProjectRpc, { id: projectId, name: "new" })).rejects.toThrow(/does not exist/);
      await expect(call(linkProjectRpc, { id: projectId, paseoProjectId: "prj_a" })).rejects.toThrow(/does not exist/);
      const draft = { kind: "task", title: "typed", description: "", status: "backlog", projectId, parentId: null };
      await expect(call(draftPutRpc, { scope: { projectId, series: "task" }, fields: draft, baseUpdatedAt: null })).rejects.toThrow(
        /does not exist/,
      );
      expect(await call(draftGetRpc, { scope: { projectId, series: "task" } })).toEqual({ draft: null });
    }
    // The inputs that named no project before are refused as input now.
    await expect(call(createTaskRpc, { title: "x" })).rejects.toThrow();
    await expect(call(createTaskRpc, { title: "x", projectId: null })).rejects.toThrow();
    await settle();
    expect(pushed.at(-1)).toMatchObject({ projects: [], tasks: [] });

    const task = await call<Task>(createTaskRpc, { title: "x", projectId: await inbox() });
    await expect(call(updateTaskRpc, { id: task.id, patch: { projectId: "prj_b" } })).rejects.toThrow(/does not exist/);
    await expect(call(updateTaskRpc, { id: task.id, patch: { projectId: null } })).rejects.toThrow();
    await settle();
    expect(pushed.at(-1)?.projects.map((project) => project.name)).toEqual(["inbox"]);
    expect(pushed.at(-1)?.tasks.map((item) => item.key)).toEqual(["T-1"]);
  });
});

describe("/pboard's access", () => {
  type AccessAnswer = { ok: true; reach: string; released: string[] } | { ok: false; message: string };
  type Tool = {
    name: string;
    input: { parse(input: unknown): unknown };
    execute(input: unknown, context: unknown): Promise<{ isError?: boolean; text?: string }>;
  };

  /**
   * The plugin with alpha (`ALP`, linked to the folder `/work/alpha`, where the session `a1` works),
   * beta (`BET`) and gamma (`GAM`), each with a task, and the session's tools as it opens.
   */
  async function board(paseo = fakePaseo({ a1: "session a1" })) {
    const started = start(ready(0), paseo);
    const { call, hooks } = started;
    const alpha = (await call<ProjectChange>(createProjectRpc, { name: "alpha", key: "ALP", paseoProjectId: "prj_a" })).project;
    const beta = (await call<ProjectChange>(createProjectRpc, { name: "beta", key: "BET" })).project;
    const gamma = (await call<ProjectChange>(createProjectRpc, { name: "gamma", key: "GAM" })).project;
    for (const project of [alpha, beta, gamma]) await call(createTaskRpc, { title: "task", projectId: project.id });
    const pushed = started.watch();
    const set = (access: unknown, agentId = "a1") => call<AccessAnswer>(setAccessRpc, { agentId, access });
    const accessOf = async (agentId = "a1") => {
      await settle();
      return pushed.at(-1)?.sessionAccess[agentId];
    };
    // As Paseo sends it: the open request names its session and carries the session's metadata.
    const request = { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: null, agentId: "a1", metadata: {} };
    const opened = (await hooks.get("agent.open.before")?.({ request }, { paseo })) as { tools: Tool[] };
    const tool = async (name: string, input: unknown) => {
      const found = opened.tools.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`no tool ${name}`);
      return found.execute(found.input.parse(input), toolContext("a1", "/work/alpha", paseo));
    };
    const item = async (ref: string) => (await call<{ task: Task }>(resolveTaskRpc, { ref })).task;
    return { ...started, alpha, beta, gamma, pushed, set, accessOf, tool, item };
  }

  it("sets exactly the access typed: own, all, or the own project plus the keys in any case, former keys and duplicates once", async () => {
    const { call, alpha, beta, gamma, set, accessOf } = await board();
    expect(await set({ keys: ["bet", "GAM", "BET"] })).toEqual({
      ok: true,
      reach: "this session's project alpha (ALP) and the projects its access adds, beta (BET) and gamma (GAM)",
      released: [],
    });
    expect(await accessOf()).toEqual({ all: false, added: [beta.id, gamma.id] });
    // A command sets the whole access: what it does not name is dropped.
    await call(setProjectKeyRpc, { id: beta.id, key: "BE" });
    expect(await set({ keys: ["Bet"] })).toEqual({
      ok: true,
      reach: "this session's project alpha (ALP) and the project its access adds, beta (BE)",
      released: [],
    });
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
    // Naming the own project stores it as added.
    expect(await set({ keys: ["alp"] })).toMatchObject({ ok: true, reach: "this session's project alpha (ALP) only" });
    expect(await accessOf()).toEqual({ all: false, added: [alpha.id] });
    expect(await set("all")).toEqual({ ok: true, reach: "every project", released: [] });
    expect(await accessOf()).toEqual({ all: true });
    expect(await set("own")).toEqual({ ok: true, reach: "this session's project alpha (ALP) only", released: [] });
    expect(await accessOf()).toEqual({ all: false, added: [] });
    expect(await set("default")).toEqual({ ok: true, reach: "this session's project alpha (ALP) only", released: [] });
    expect(await accessOf()).toBeUndefined();
  });

  it("names the access without the own project's name when Paseo cannot say where the session is", async () => {
    const { set } = await board(fakePaseo({ a1: { title: "session a1", cwd: "/work/alpha", workspaceId: "w1" } }, {}, ["w1"]));
    expect(await set({ keys: ["BET"] })).toEqual({
      ok: true,
      reach: "this session's project and the project its access adds, beta (BET)",
      released: [],
    });
    expect(await set("default")).toEqual({
      ok: true,
      reach: "this session's project default (use task_projects for the current reach)",
      released: [],
    });
  });

  it("refuses an unknown key, and an archived project the access does not have, changing nothing", async () => {
    const { call, beta, gamma, set, accessOf } = await board();
    await set({ keys: ["BET"] });
    // ALL is a key in capitals, and no project has it yet.
    expect(await set({ keys: ["ALL"] })).toEqual({ ok: false, message: 'No project has the key "ALL".' });
    expect(await set({ keys: ["GAM", "xy"] })).toEqual({ ok: false, message: 'No project has the key "xy".' });
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
    const all = (await call<ProjectChange>(createProjectRpc, { name: "allsorts", key: "ALL" })).project;
    expect(await set({ keys: ["ALL"] })).toMatchObject({
      ok: true,
      reach: "this session's project alpha (ALP) and the project its access adds, allsorts (ALL)",
    });
    expect(await accessOf()).toEqual({ all: false, added: [all.id] });

    await set({ keys: ["BET"] });
    await call(archiveProjectRpc, { id: gamma.id });
    expect(await set({ keys: ["BET", "GAM"] })).toEqual({
      ok: false,
      message: "The project gamma (GAM) is archived; restore it in the task board's Projects view to add it.",
    });
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
    // An archived project the access has already stays when it is named again.
    await call(restoreProjectRpc, { id: gamma.id });
    await set({ keys: ["BET", "GAM"] });
    await call(archiveProjectRpc, { id: gamma.id });
    expect(await set({ keys: ["gam"] })).toMatchObject({
      ok: true,
      reach: "this session's project alpha (ALP) and the project its access adds, gamma (GAM, archived, so out of reach until restored)",
    });
    expect(await accessOf()).toEqual({ all: false, added: [gamma.id] });
  });

  it("releases the items the session holds outside the narrowed access, as the user's, and names them", async () => {
    const { call, item, set } = await board();
    await set("all");
    for (const ref of ["ALP-1", "BET-1"]) {
      const { id } = await item(ref);
      await call(assignTaskRpc, { id, assignee: { agentId: "a1", title: "s" } });
    }

    expect(await set({ keys: ["GAM"] })).toEqual({
      ok: true,
      reach: "this session's project alpha (ALP) and the project its access adds, gamma (GAM)",
      released: ["BET-1"],
    });
    const released = await item("BET-1");
    expect(released.assignee).toBeNull();
    const { events } = await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: released.id });
    expect(events[0]).toMatchObject({ type: "revoked", actor: { kind: "user" } });
    expect((await item("ALP-1")).assignee?.agentId).toBe("a1");
  });

  it("fails without changes, saying why, when Paseo cannot say where a session that holds items is", async () => {
    const paseo = fakePaseo({ a1: { title: "session a1", cwd: "/work/alpha", workspaceId: "w1" }, a2: "session a2" }, {}, ["w1"]);
    const { call, item, beta, set, accessOf } = await board(paseo);
    await set({ keys: ["BET"] });
    const { id } = await item("BET-1");
    await call(assignTaskRpc, { id, assignee: { agentId: "a1", title: "s" } });
    await expect(set("own")).rejects.toThrow("Could not find where the session a1 is: workspace w1 lookup failed");
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
    expect((await item("BET-1")).assignee?.agentId).toBe("a1");
    // A session that holds nothing needs no answer from Paseo.
    expect(await set("all", "a2")).toMatchObject({ ok: true });
  });

  it("is kept over a restart of the plugin", async () => {
    const { beta, set, stop } = await board();
    await set({ keys: ["BET"] });
    await stop();
    const again = start(ready(0)).watch();
    await settle();
    expect(again.at(-1)?.sessionAccess).toEqual({ a1: { all: false, added: [beta.id] } });
  });

  it("widens a running session's tools at once, and narrows them at once", async () => {
    const { set, tool } = await board();
    const refused = async () => (await tool("task_read", { key: "BET-1" })).isError === true;
    expect(await refused()).toBe(true);
    await set({ keys: ["BET"] });
    expect(await refused()).toBe(false);
    await set("own");
    expect(await refused()).toBe(true);
    await set("all");
    expect(await refused()).toBe(false);
  });

  it("is widened by /ptask for an item outside it, in the same write as the claim, so the agent keeps the item", async () => {
    const { call, item, beta, accessOf, tool, pushed } = await board();
    const before = pushed.length;
    expect(await call(claimTaskRpc, { ref: "BET-1", assignee: { agentId: "a1", title: "s" }, takeover: false })).toMatchObject({
      ok: true,
      task: { key: "BET-1", assignee: { agentId: "a1" }, status: "in_progress" },
      added: { name: "beta", key: "BET" },
    });
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
    expect(pushed.length - before).toBe(1);
    // Its next tool call reaches the item, and the backstop leaves it held.
    expect((await tool("task_read", { key: "BET-1" })).isError).toBeFalsy();
    expect((await item("BET-1")).assignee?.agentId).toBe("a1");
    // Items the access covers add nothing: the own project's, and the added project's.
    for (const ref of ["ALP-1", "BET-1"]) {
      expect(await call(claimTaskRpc, { ref, assignee: { agentId: "a1", title: "s" }, takeover: false })).toMatchObject({
        ok: true,
        added: null,
      });
    }
    expect(await accessOf()).toEqual({ all: false, added: [beta.id] });
  });

  it("is not widened by a refused /ptask, nor under all", async () => {
    const { call, item, gamma, set, accessOf } = await board();
    const claim = (ref: string, takeover = false) =>
      call<{ ok: boolean; added?: unknown }>(claimTaskRpc, { ref, assignee: { agentId: "a1", title: "s" }, takeover });
    const held = await item("GAM-1");
    await set({ keys: ["GAM"] }, "a2");
    await call(assignTaskRpc, { id: held.id, assignee: { agentId: "a2", title: "other" } });
    const archived = await call<Task>(createTaskRpc, { title: "shelved", projectId: gamma.id });
    await call(archiveTaskRpc, { id: archived.id });
    expect(await claim("GAM-1")).toMatchObject({ ok: false, reason: "held" });
    expect(await claim(archived.key, true)).toMatchObject({ ok: false, reason: "archived" });
    expect(await claim("GAM-9")).toMatchObject({ ok: false, reason: "unknown" });
    const other = (await call<ProjectChange>(createProjectRpc, { name: "other", key: "OTH" })).project;
    await call(createTaskRpc, { title: "t", projectId: other.id });
    await call(archiveProjectRpc, { id: other.id });
    expect(await claim("OTH-1", true)).toMatchObject({ ok: false, reason: "archived" });
    expect(await accessOf()).toBeUndefined();
    expect(await claim("GAM-1", true)).toMatchObject({ ok: true, added: { key: "GAM" } });
    expect(await accessOf()).toEqual({ all: false, added: [gamma.id] });

    await set("all");
    expect(await claim("BET-1")).toMatchObject({ ok: true, added: null });
    expect(await accessOf()).toEqual({ all: true });
  });

  it("is widened by /ptask when Paseo cannot say where the session is: the item's project is added unless the access has it", async () => {
    const paseo = fakePaseo({ a1: { title: "session a1", cwd: "/work/alpha", workspaceId: "w1" } }, {}, ["w1"]);
    const { call, alpha, accessOf } = await board(paseo);
    // The own project is not known then, so even its item adds it, which only keeps it after a relink.
    expect(await call(claimTaskRpc, { ref: "ALP-1", assignee: { agentId: "a1", title: "s" }, takeover: false })).toMatchObject({
      ok: true,
      added: { key: "ALP" },
    });
    expect(await accessOf()).toEqual({ all: false, added: [alpha.id] });
  });
});

describe("the apps' changes that release items for lost access", () => {
  type Preview = { ok: true; released: ReleasedItem[] } | { ok: false; message: string };
  const first = { agentId: "a1", title: "first session" };

  /**
   * The plugin with alpha (`ALP`, linked to `/work/alpha`, where the session `a1` works), beta
   * (`BET`) and gamma (`GAM`), each with a task, and a stand-in for Paseo that records messages.
   */
  async function board(
    sessions: Record<string, FakeSession> = { a1: "first session" },
    failing: string[] = [],
    unreachable: string[] = [],
  ) {
    const messages = inbox(unreachable);
    const started = start(ready(0), fakePaseo(sessions, {}, failing, messages));
    const { call } = started;
    const alpha = (await call<ProjectChange>(createProjectRpc, { name: "alpha", key: "ALP", paseoProjectId: "prj_a" })).project;
    const beta = (await call<ProjectChange>(createProjectRpc, { name: "beta", key: "BET" })).project;
    const gamma = (await call<ProjectChange>(createProjectRpc, { name: "gamma", key: "GAM" })).project;
    for (const project of [alpha, beta, gamma]) await call(createTaskRpc, { title: `${project.name} task`, projectId: project.id });
    const item = async (ref: string) => (await call<{ task: Task }>(resolveTaskRpc, { ref })).task;
    const hold = async (ref: string, assignee: Assignee = first) => call<Task>(assignTaskRpc, { id: (await item(ref)).id, assignee });
    const preview = (change: unknown) => call<Preview>(previewReleaseRpc, change);
    const keysOf = (answer: { released: ReleasedItem[] }) => answer.released.map((released) => released.key);
    const lastEvent = async (ref: string) => (await call<{ events: TaskEvent[] }>(taskHistoryRpc, { id: (await item(ref)).id })).events[0];
    return { ...started, messages, alpha, beta, gamma, item, hold, preview, keysOf, lastEvent };
  }

  it("previews and releases only assignments lost by unlinking a meta board, with one notice", async () => {
    const { call, messages, beta, hold, preview, keysOf, item, lastEvent } = await board();
    const link = { id: beta.id, paseoProjectId: "prj_a" };
    await call(linkProjectRpc, link);
    await hold("ALP-1");
    await hold("BET-1");
    const previewed = await preview({ kind: "unlink", ...link });
    expect(previewed).toEqual({ ok: true, released: [{ key: "BET-1", title: "beta task", assignee: first }] });
    expect((await item("BET-1")).assignee).toEqual(first);
    expect(messages.sent).toEqual([]);
    const unlinked = await call<ProjectChange>(unlinkProjectRpc, link);
    expect(keysOf(unlinked)).toEqual(["BET-1"]);
    expect(unlinked).toMatchObject({ project: { key: "BET", links: [] }, untold: [] });
    expect((await item("BET-1")).assignee).toBeNull();
    expect(await lastEvent("BET-1")).toMatchObject({ type: "revoked", actor: { kind: "user" } });
    expect((await item("ALP-1")).assignee).toEqual(first);
    expect(messages.sent).toEqual([
      [
        "a1",
        releaseNotice("The user changed the Paseo projects associated with board beta (BET). Use task_projects to check current access.", [
          "BET-1",
        ]),
        { activeTurnBehavior: "queue" },
      ],
    ]);
  });

  it("replacing a project board's folder releases lost work and a session Paseo no longer knows", async () => {
    const { call, messages, alpha, hold, preview, keysOf, item } = await board();
    await hold("ALP-1");
    await call(setAccessRpc, { agentId: "gone", access: { keys: ["GAM"] } });
    await hold("GAM-1", { agentId: "gone", title: "old session" });
    const replacement = { id: alpha.id, paseoProjectId: "prj_b" };
    const previewed = await preview({ kind: "link", ...replacement });
    expect(previewed.ok && keysOf(previewed)).toEqual(["ALP-1", "GAM-1"]);
    const linked = await call<ProjectChange>(linkProjectRpc, replacement);
    expect(keysOf(linked)).toEqual(["ALP-1", "GAM-1"]);
    expect(linked.project.links.map((link) => link.paseoProjectId)).toEqual(["prj_b"]);
    for (const ref of ["ALP-1", "GAM-1"]) expect((await item(ref)).assignee).toBeNull();
    expect(messages.sent.map(([agentId]) => agentId)).toEqual(["a1"]);
    expect(linked.untold).toEqual([]);
  });

  it("an additive link keeps the own board and still releases a session moved out of reach by Paseo", async () => {
    const second = { agentId: "a2", title: "second session" };
    const sessions: Record<string, FakeSession> = { a1: "first session", a2: "second session" };
    const { call, messages, alpha, beta, hold, item } = await board(sessions);
    await call(createTaskRpc, { title: "another alpha task", projectId: alpha.id });
    await hold("ALP-1", second);
    await hold("ALP-2");
    sessions.a2 = { title: "second session", cwd: "/work/gamma" };
    await call(linkProjectRpc, { id: beta.id, paseoProjectId: "prj_a" });
    expect(messages.sent.map(([id, text]) => [id, text])).toEqual([
      [
        "a2",
        releaseNotice("The user changed the Paseo projects associated with board beta (BET). Use task_projects to check current access.", [
          "ALP-1",
        ]),
      ],
    ]);
    expect((await item("ALP-2")).assignee).toEqual(first);
  });

  it("creating an associated meta board keeps held work and creating a second project board fails even in preview", async () => {
    const { call, hold, preview, item } = await board();
    await hold("ALP-1");
    const project = { name: "delta", paseoProjectId: "prj_a" };
    await expect(preview({ kind: "create", project })).rejects.toThrow(/already/);
    const meta = { ...project, kind: "meta" };
    expect(await preview({ kind: "create", project: meta })).toEqual({ ok: true, released: [] });
    expect((await call<ProjectChange>(createProjectRpc, meta)).released).toEqual([]);
    expect((await item("ALP-1")).assignee).toEqual(first);
    expect(await preview({ kind: "create", project: { name: "epsilon" } })).toEqual({ ok: true, released: [] });
  });

  it("fails a change to a link without writing anything, naming the session, when Paseo cannot say where a holder is", async () => {
    const sessions = { a1: { title: "first session", cwd: "/work/alpha", workspaceId: "w1" } };
    const { call, messages, beta, hold, preview, item, watch } = await board(sessions, ["w1"]);
    // An added project needs no answer from Paseo to be assigned.
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["BET"] } });
    await hold("BET-1");
    const pushed = watch();
    await settle();
    const before = pushed.length;
    const failure = "Could not find where the session a1 is: workspace w1 lookup failed";
    await expect(preview({ kind: "unlink", id: beta.id, paseoProjectId: "prj_a" })).rejects.toThrow(failure);
    await expect(call(unlinkProjectRpc, { id: beta.id, paseoProjectId: "prj_a" })).rejects.toThrow(failure);
    await expect(call(createProjectRpc, { name: "delta", paseoProjectId: "prj_a" })).rejects.toThrow(failure);
    await settle();
    expect(pushed.length).toBe(before);
    expect(pushed.at(-1)?.projects.map((project) => [project.key, project.links.length])).toEqual([
      ["ALP", 1],
      ["BET", 0],
      ["GAM", 0],
    ]);
    expect((await item("BET-1")).assignee).toEqual(first);
    expect(messages.sent).toEqual([]);
    // A change that concerns no folder asks Paseo nothing.
    expect((await call<ProjectChange>(createProjectRpc, { name: "delta" })).project.key).toBe("DEL");
  });

  it("keeps a change whose notice could not be sent, and names the session that was not told", async () => {
    const { call, alpha, hold, item } = await board({ a1: "first session" }, [], ["a1"]);
    await hold("ALP-1");
    const unlinked = await call<ProjectChange>(linkProjectRpc, { id: alpha.id, paseoProjectId: "prj_b" });
    expect(unlinked).toMatchObject({ released: [{ key: "ALP-1" }], untold: ["first session"] });
    expect((await item("ALP-1")).assignee).toBeNull();
  });

  it("moving a held item outside its holder's access previews and releases it and tells the agent; other changes release nothing", async () => {
    const { call, messages, alpha, beta, gamma, hold, preview, keysOf, item, lastEvent } = await board();
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["GAM"] } });
    const held = await hold("ALP-1");

    // A status change, and a move into an added project, release nothing.
    expect(await preview({ kind: "update", id: held.id, patch: { status: "todo" } })).toEqual({ ok: true, released: [] });
    expect(await preview({ kind: "update", id: held.id, patch: { projectId: gamma.id } })).toEqual({ ok: true, released: [] });
    // The app lists the item by the key the user is editing, which the move then changes.
    const previewed = await preview({ kind: "update", id: held.id, patch: { projectId: beta.id } });
    expect(previewed.ok && keysOf(previewed)).toEqual(["ALP-1"]);
    expect((await item("ALP-1")).projectId).not.toBe(beta.id);

    const moved = await call<ItemChange>(updateTaskRpc, { id: held.id, patch: { projectId: beta.id } });
    expect(moved).toMatchObject({ task: { key: "BET-2", assignee: null }, released: [{ key: "ALP-1", assignee: first }], untold: [] });
    expect(await lastEvent("BET-2")).toMatchObject({ type: "revoked", actor: { kind: "user" } });
    // The agent knows the item by its old key, and learns the new one.
    expect(messages.sent.map(([agentId, text]) => [agentId, text])).toEqual([
      ["a1", releaseNotice("The user moved ALP-1 to the project beta (BET), where it is now BET-2.", ["BET-2"])],
    ]);

    // Into the own project it stays held.
    const other = await hold("GAM-1");
    const kept = await call<ItemChange>(updateTaskRpc, { id: other.id, patch: { projectId: alpha.id } });
    expect(kept).toMatchObject({ task: { key: "ALP-2", assignee: first }, released: [] });
  });

  it("refuses to assign an item outside the receiving session's access, naming its project, and assigns one inside it", async () => {
    const { call, hold, item } = await board({ a1: "first session", a2: { title: "second session", cwd: "/work/beta" } });
    await hold("ALP-1");
    await expect(hold("BET-1")).rejects.toThrow(
      "BET-1 is in the project beta (BET), which is outside the access of “first session”. Add BET under Access in that session's Tasks dialog, or type /pboard BET or /ptask BET-1 in that session.",
    );
    // Taking over checks the same; a session in a folder without a project has nothing of its own.
    await expect(
      call(assignTaskRpc, { id: (await item("ALP-1")).id, assignee: { agentId: "a2", title: "s" }, takeover: true }),
    ).rejects.toThrow(/ALP-1 is in the project alpha \(ALP\), which is outside the access of “second session”/);
    await expect(hold("BET-1", { agentId: "nobody", title: null })).rejects.toThrow("Paseo no longer knows the session nobody");
    expect((await item("BET-1")).assignee).toBeNull();
    await call(setAccessRpc, { agentId: "a1", access: { projectIds: [(await item("BET-1")).projectId] } });
    expect((await hold("BET-1")).assignee).toEqual(first);
    // Unassigning needs no access.
    expect((await call<Task>(assignTaskRpc, { id: (await item("BET-1")).id, assignee: null })).assignee).toBeNull();
  });

  it("fails an assignment without assigning, naming the session, when Paseo cannot say where the receiving session is", async () => {
    const sessions = { a1: { title: "first session", cwd: "/work/alpha", workspaceId: "w1" } };
    const { call, hold, item, alpha } = await board(sessions, ["w1"]);
    await expect(hold("ALP-1")).rejects.toThrow("Could not find where the session a1 is: workspace w1 lookup failed");
    expect((await item("ALP-1")).assignee).toBeNull();
    // An added project needs no answer from Paseo.
    await call(setAccessRpc, { agentId: "a1", access: { projectIds: [alpha.id] } });
    expect((await hold("ALP-1")).assignee).toEqual(first);
  });

  it("rechecks access against the item's current project when a move lands during assignment", async () => {
    const base = fakePaseo({ a1: "first session" });
    let onLookup: (() => Promise<void>) | null = null;
    const paseo = {
      ...base,
      agents: {
        ref: (id: string) => {
          const ref = base.agents.ref(id);
          return {
            ...ref,
            refresh: async () => {
              const run = onLookup;
              onLookup = null;
              if (run) await run();
              return ref.refresh();
            },
          };
        },
      },
    } as typeof base;
    const { call } = start(ready(0), paseo);
    const alpha = (await call<ProjectChange>(createProjectRpc, { name: "alpha", key: "ALP", paseoProjectId: "prj_a" })).project;
    const beta = (await call<ProjectChange>(createProjectRpc, { name: "beta", key: "BET" })).project;
    const task = await call<Task>(createTaskRpc, { title: "moves mid-assign", projectId: alpha.id });

    // Move the item into beta while assignTaskRpc is awaiting Paseo for a1's folder.
    onLookup = async () => {
      await call(updateTaskRpc, { id: task.id, patch: { projectId: beta.id } });
    };
    await expect(call(assignTaskRpc, { id: task.id, assignee: first })).rejects.toThrow(
      /BET-1 is in the project beta \(BET\), which is outside the access of “first session”/,
    );
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.assignee).toBeNull();
  });

  it("previews an access change from the Access row as the change then releases it, and sets it by project id", async () => {
    const { call, beta, gamma, hold, preview, keysOf, item, watch } = await board();
    await call(setAccessRpc, { agentId: "a1", access: "all" });
    await hold("ALP-1");
    await hold("BET-1");
    const previewed = await preview({ kind: "access", agentId: "a1", access: { projectIds: [gamma.id] } });
    expect(previewed.ok && keysOf(previewed)).toEqual(["BET-1"]);
    expect((await item("BET-1")).assignee).toEqual(first);
    const pushed = watch();
    expect(await call(setAccessRpc, { agentId: "a1", access: { projectIds: [gamma.id, gamma.id] } })).toEqual({
      ok: true,
      reach: "this session's project alpha (ALP) and the project its access adds, gamma (GAM)",
      released: ["BET-1"],
    });
    await settle();
    expect(pushed.at(-1)?.sessionAccess.a1).toEqual({ all: false, added: [gamma.id] });

    // What the Access row cannot set is answered, by preview and change alike, and changes nothing.
    await call(archiveProjectRpc, { id: beta.id });
    const refused = { ok: false, message: "The project beta (BET) is archived; restore it in the task board's Projects view to add it." };
    expect(await preview({ kind: "access", agentId: "a1", access: { projectIds: [beta.id] } })).toEqual(refused);
    expect(await call(setAccessRpc, { agentId: "a1", access: { projectIds: [beta.id] } })).toEqual(refused);
    expect(await preview({ kind: "access", agentId: "a1", access: { projectIds: ["tp_missing"] } })).toEqual({
      ok: false,
      message: "One of these projects no longer exists.",
    });
  });
});

describe("session hooks", () => {
  const hookAgent = (id: string, metadata: Record<string, unknown> = {}) => ({ id, title: `session ${id}`, cwd: "/", metadata });

  it("hand a successor its predecessor's grant, also one created after the predecessor was archived, and no other session", async () => {
    const { call, hooks, watch, paseo } = start(ready(0));
    const pushed = watch();
    const created = hooks.get("agent.create.after");
    await call(setAccessRpc, { agentId: "old1", access: "all" });
    await call(setAccessRpc, { agentId: "old2", access: "all" });
    await created?.({ agent: hookAgent("new1", { [PREDECESSOR_KEY]: "old1" }) }, { paseo });
    await hooks.get("agent.archive.after")?.({ agent: hookAgent("old2"), archivedAt: "" }, {});
    await created?.({ agent: hookAgent("new2", { [PREDECESSOR_KEY]: "old2" }) }, { paseo });
    // A session a granted one created through Paseo is its child, not its successor.
    await created?.({ agent: { ...hookAgent("child"), parentAgentId: "old1" } }, { paseo });
    await created?.({ agent: hookAgent("plain", { [PREDECESSOR_KEY]: "never-granted" }) }, { paseo });
    const all = { all: true };
    expect(pushed.at(-1)?.sessionAccess).toEqual({ new1: all, new2: all, old1: all, old2: all });
  });

  it("release an archived session's items and hand a successor its predecessor's items", async () => {
    const { call, hooks, inbox, paseo } = start(ready(0));
    const task = await call<Task>(createTaskRpc, { title: "t", projectId: await inbox() });
    await call(claimTaskRpc, { ref: task.key, assignee: { agentId: "old", title: null }, takeover: false });

    await hooks.get("agent.archive.after")?.({ agent: hookAgent("old"), archivedAt: "" }, {});
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.releasedFrom).toBe("old");

    // Metadata from an older plugin's session start is ignored.
    await hooks.get("agent.create.after")?.({ agent: hookAgent("other", { taskbook: { taskId: task.id } }) }, { paseo });
    await hooks.get("agent.create.after")?.({ agent: hookAgent("new", { [PREDECESSOR_KEY]: "old" }) }, { paseo });
    expect((await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.assignee).toEqual({ agentId: "new", title: "session new" });
  });

  /**
   * `old`, in the folder of Web shop (WS), takes WS-1 with /ptask, which adds nothing to its access;
   * then `new` continues it after a handoff, in `old`'s workspace `w1`, whose lookup fails with `failing`.
   */
  async function handOff(failing: string[] = []) {
    const successor = { title: "new session", cwd: "/work/alpha", workspaceId: "w1" };
    const paseo = fakePaseo({ old: "old session", new: successor }, { w1: "prj_a" }, failing);
    const { call, hooks, watch } = start(ready(0), paseo);
    const pushed = watch();
    const ws = (await call<ProjectChange>(createProjectRpc, { name: "Web shop", key: "WS", paseoProjectId: "prj_a" })).project;
    const task = await call<Task>(createTaskRpc, { title: "t", projectId: ws.id });
    const claimed = await call(claimTaskRpc, { ref: task.key, assignee: { agentId: "old", title: null }, takeover: false });
    expect(claimed).toMatchObject({ ok: true, added: null });
    const metadata = { [PREDECESSOR_KEY]: "old" };
    await hooks.get("agent.create.after")?.({ agent: { ...hookAgent("new", metadata), ...successor } }, { paseo });
    const request = { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: "w1", agentId: "new", metadata };
    const opened = (await hooks.get("agent.open.before")?.({ request }, { paseo })) as { appendSystemPrompt: string[] };
    await settle();
    const held = (await call<{ task: Task }>(getTaskRpc, { id: task.id })).task.assignee?.agentId;
    return { ws, held, access: pushed.at(-1)?.sessionAccess.new, guidance: opened.appendSystemPrompt[0] };
  }

  it("hand a successor its predecessor's items without adding its own project to its access", async () => {
    const { held, access, guidance } = await handOff();
    expect(held).toBe("new");
    // Own only, which the board does not carry.
    expect(access).toBeUndefined();
    expect(guidance).toContain("items in this session's project Web shop (WS) only;");
  });

  it("add the projects of a successor's items when Paseo cannot say where it is, which keeps them in reach", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ws, held, access, guidance } = await handOff(["w1"]);
    expect(held).toBe("new");
    expect(access).toEqual({ all: false, added: [ws.id] });
    // Stored as added, the own project is still named as the own project.
    expect(guidance).toContain("items in this session's project Web shop (WS) only;");
    expect(errors).toHaveBeenCalledWith("taskbook:", expect.stringContaining("Could not find where the session new is"));
  });

  it("ask Paseo where a successor is only when its predecessor has items to hand over", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const successor = { title: "new session", cwd: "/work/alpha", workspaceId: "w1" };
    const paseo = fakePaseo({ old: "old session", new: successor }, { w1: "prj_a" }, ["w1"]);
    const { call, hooks, watch } = start(ready(0), paseo);
    const pushed = watch();
    await call(setAccessRpc, { agentId: "old", access: "all" });
    const metadata = { [PREDECESSOR_KEY]: "old" };
    await hooks.get("agent.create.after")?.({ agent: { ...hookAgent("new", metadata), ...successor } }, { paseo });
    await settle();
    expect(pushed.at(-1)?.sessionAccess.new).toEqual({ all: true });
    expect(errors).not.toHaveBeenCalled();
  });

  it("give interactive sessions the tools and the board's guidance, and history loads nothing", async () => {
    const { call, hooks, paseo } = start(ready(0));
    const open = hooks.get("agent.open.before");
    // As Paseo sends it: the open request names its session and carries the session's metadata.
    const request = { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: null, agentId: "a1", metadata: {} };
    type Opened = { tools: { name: string }[]; appendSystemPrompt: string[] };
    const opening = async () => (await open?.({ request }, { paseo })) as Opened;
    const guidance = async () => (await opening()).appendSystemPrompt[0];
    const opened = await opening();
    expect(opened.tools.map((tool) => tool.name)).toContain("task_read");
    expect(await open?.({ request: { ...request, purpose: "history" } }, { paseo })).toBeUndefined();

    // Without a project for the folder, the block points at the tool that knows the state later on.
    const none = "This session's folder has no task project now; task_projects reports the current state.";
    expect(await guidance()).toContain(none);
    const { id } = (await call<ProjectChange>(createProjectRpc, { name: "Web shop", key: "WS", paseoProjectId: "prj_a" })).project;
    expect(await guidance()).toContain("This session's project is Web shop, key WS.");
    // The session works on its own project; only the user can widen it, and a /pboard that arrives as text was not run.
    const reach = async () => (await guidance())?.match(/The task_\* tools list, search, create and update items in (.*?); task_list/)?.[1];
    const OWN_ONLY = "this session's project Web shop (WS) only";
    expect(await reach()).toBe(OWN_ONLY);
    expect(await guidance()).toMatch(/`\/pboard KEY…`.*each command replaces the whole access.*`\/pboard all`.*`\/pboard own`/);
    expect(await guidance()).toMatch(/When a tool refuses, give the user the command it names; you cannot run these commands/);
    // A /ptask that arrives as text can be refused for an item outside the access; sent again, the app runs it.
    expect(await guidance()).toMatch(
      /If that update is refused, tell the user what the refusal says; a `\/ptask` sent again now runs in the app/,
    );
    expect(await guidance()).toMatch(/consists of a `\/pboard` command.*ask the user to send it again/);
    expect(await guidance()).not.toContain("across projects");
    // A widened session is told so when it opens: the access outlives the notice that announced it.
    await call(setAccessRpc, { agentId: "a1", access: "all" });
    expect(await reach()).toBe("every project");
    // The added projects by name and key, an archived one marked; whoever added them, the user or a handoff.
    const beta = (await call<ProjectChange>(createProjectRpc, { name: "beta", key: "BET" })).project;
    const gamma = (await call<ProjectChange>(createProjectRpc, { name: "gamma", key: "GAM" })).project;
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["BET", "GAM"] } });
    await call(archiveProjectRpc, { id: gamma.id });
    expect(await reach()).toBe(
      "this session's project Web shop (WS) and the projects its access adds, beta (BET) and gamma (GAM, archived, so out of reach until restored)",
    );
    expect(await guidance()).not.toContain("/pboard,");
    // The own project stored as added is the own project still, not an added one.
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["WS", "BET"] } });
    expect(await reach()).toBe("this session's project Web shop (WS) and the project its access adds, beta (BET)");
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["WS"] } });
    expect(await reach()).toBe(OWN_ONLY);
    // Without a project for the folder, the tools work in the added projects only.
    await call(setAccessRpc, { agentId: "a1", access: { keys: ["BET"] } });
    await call(linkProjectRpc, { id, paseoProjectId: "prj_new" });
    expect(await guidance()).toContain(none);
    expect(await reach()).toBe("only the added project beta (BET)");
    // Without any project, that is the state for now, which task_projects explains.
    await call(setAccessRpc, { agentId: "a1", access: "own" });
    expect(await reach()).toBe("no project for now (task_projects says why and what the user can do)");
    for (const gone of ["Global items", "global", "prj_a", id, beta.id]) expect(await guidance()).not.toContain(gone);
  });

  it("reflect project default access in guidance, RPC previews, releases, notices, archiving and handoffs", async () => {
    const sent: [string, string, unknown][] = [];
    const basePaseo = fakePaseo({
      a1: { title: "alpha default", cwd: "/work/alpha" },
      a2: { title: "alpha pinned", cwd: "/work/alpha" },
      a3: { title: "gamma default", cwd: "/work/gamma" },
      old: { title: "overridden old", cwd: "/work/alpha" },
      next: { title: "successor", cwd: "/work/alpha" },
    });
    const paseo = {
      ...basePaseo,
      agents: {
        ref: (id: string) => ({
          ...basePaseo.agents.ref(id),
          send: async (text: string, options: unknown) => {
            sent.push([id, text, options]);
          },
        }),
      },
    };
    const { call, hooks, watch } = start(ready(0), paseo as unknown as typeof basePaseo);
    const pushed = watch();
    const alpha = (await call<ProjectChange>(createProjectRpc, { name: "alpha", key: "ALP", paseoProjectId: "prj_a" })).project;
    const beta = (await call<ProjectChange>(createProjectRpc, { name: "beta", key: "BET", paseoProjectId: "prj_b" })).project;
    const gamma = (await call<ProjectChange>(createProjectRpc, { name: "gamma", key: "GAM", paseoProjectId: "prj_c" })).project;
    const bet1 = await call<Task>(createTaskRpc, { title: "b1", projectId: beta.id });
    const bet2 = await call<Task>(createTaskRpc, { title: "b2", projectId: beta.id });
    const bet3 = await call<Task>(createTaskRpc, { title: "b3", projectId: beta.id });
    const gam1 = await call<Task>(createTaskRpc, { title: "g1", projectId: gamma.id });

    // Configure alpha -> [beta] and gamma -> [beta]. Widening needs no Paseo calls and releases nothing.
    expect(await call<ProjectChange>(setProjectDefaultAccessRpc, { id: alpha.id, access: { all: false, added: [beta.id] } })).toMatchObject(
      { project: { defaultAccess: { all: false, added: [beta.id] } }, released: [], untold: [] },
    );
    await call(setProjectDefaultAccessRpc, { id: gamma.id, access: { all: false, added: [beta.id] } });

    // Guidance for a1 in alpha includes beta via alpha's default and mentions `/pboard default`.
    const open = hooks.get("agent.open.before");
    const opened = (await open?.(
      { request: { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: null, agentId: "a1", metadata: {} } },
      { paseo },
    )) as { appendSystemPrompt: string[] };
    expect(opened.appendSystemPrompt[0]).toContain("this session's project alpha (ALP) and the project its access adds, beta (BET)");
    expect(opened.appendSystemPrompt[0]).toContain("`/pboard default`");

    // Assign BET-1 to a1 (allowed via alpha's default!), BET-2 to explicitly overridden a2, BET-3 to a3 (in gamma).
    await call(assignTaskRpc, { id: bet1.id, assignee: { agentId: "a1", title: "alpha default" } });
    await call(setAccessRpc, { agentId: "a2", access: { projectIds: [beta.id] } });
    await call(assignTaskRpc, { id: bet2.id, assignee: { agentId: "a2", title: "alpha pinned" } });
    await call(assignTaskRpc, { id: bet3.id, assignee: { agentId: "a3", title: "gamma default" } });

    // Preview narrowing alpha's default back to own-only lists only a1's BET-1.
    const preview = await call<{ ok: true; released: ReleasedItem[] }>(previewReleaseRpc, {
      kind: "project-default-access",
      id: alpha.id,
      access: { all: false, added: [] },
    });
    expect(preview).toEqual({
      ok: true,
      released: [{ key: "BET-1", title: "b1", assignee: { agentId: "a1", title: "alpha default" } }],
    });

    // Narrowing alpha's default releases BET-1 and sends one queued notice to a1 only.
    const narrowed = await call<ProjectChange>(setProjectDefaultAccessRpc, { id: alpha.id, access: { all: false, added: [] } });
    expect(narrowed.released.map((item) => item.key)).toEqual(["BET-1"]);
    expect(narrowed.untold).toEqual([]);
    expect(sent).toEqual([
      ["a1", releaseNotice("The user changed the default access of project alpha (ALP).", ["BET-1"]), { activeTurnBehavior: "queue" }],
    ]);
    // a2 (overridden) and a3 (in gamma) keep their items.
    expect((await call<{ task: Task }>(getTaskRpc, { id: bet2.id })).task.assignee?.agentId).toBe("a2");
    expect((await call<{ task: Task }>(getTaskRpc, { id: bet3.id })).task.assignee?.agentId).toBe("a3");

    // Archiving gamma (which has defaultAccess -> [beta]) previews and releases a3's BET-3 and notifies a3.
    sent.length = 0;
    const archivePreview = await call<{ ok: true; released: ReleasedItem[] }>(previewReleaseRpc, {
      kind: "archive-project",
      id: gamma.id,
    });
    expect(archivePreview.released.map((item) => item.key)).toEqual(["BET-3"]);
    const archived = await call<ProjectChange>(archiveProjectRpc, { id: gamma.id });
    expect(archived.released.map((item) => item.key)).toEqual(["BET-3"]);
    expect(sent).toEqual([
      [
        "a3",
        releaseNotice("The user archived project gamma (GAM), so its access grants no longer apply.", ["BET-3"]),
        { activeTurnBehavior: "queue" },
      ],
    ]);

    // Handoff (`agent.create.after`): overridden predecessor `old` (access = [gamma] after restoring gamma) in alpha (default = [beta])
    // hands off GAM-1 to `next` without leaking beta from alpha's default.
    await call(restoreProjectRpc, { id: gamma.id });
    await call(setProjectDefaultAccessRpc, { id: alpha.id, access: { all: false, added: [beta.id] } });
    await call(setAccessRpc, { agentId: "old", access: { projectIds: [gamma.id] } });
    await call(assignTaskRpc, { id: gam1.id, assignee: { agentId: "old", title: "overridden old" } });
    await hooks.get("agent.create.after")?.(
      { agent: { ...hookAgent("next", { [PREDECESSOR_KEY]: "old" }), cwd: "/work/alpha" } },
      { paseo },
    );
    await settle();
    expect(pushed.at(-1)?.sessionAccess.next).toEqual({ all: false, added: [gamma.id] });
    expect((await call<{ task: Task }>(getTaskRpc, { id: gam1.id })).task.assignee?.agentId).toBe("next");
  });

  it("approve the plugin's own tools", async () => {
    const { hooks } = start(ready(0));
    const responses: unknown[] = [];
    const paseo = { agents: { ref: () => ({ respondToPermission: async (answer: unknown) => responses.push(answer) }) } };
    const permission = hooks.get("agent.permission.before");
    await permission?.({ agent: hookAgent("a1"), request: { id: "r1", kind: "tool", name: "mcp__paseo__task_read" } }, { paseo });
    await permission?.({ agent: hookAgent("a1"), request: { id: "r2", kind: "tool", name: "Bash", input: {} } }, { paseo });
    expect(responses).toEqual([{ requestId: "r1", response: { behavior: "allow" } }]);
  });
});

it("hosts peer modules without giving them board operations or dropping the task tools", async () => {
  const { call, hooks, inbox, paseo, stop } = start(ready(0));
  const request = { purpose: "interactive", tools: [], cwd: "/work/alpha", workspaceId: null, agentId: "a1", metadata: {} };
  const opened = await hooks.get("agent.open.before")?.({ request }, { paseo });
  expect(opened).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: "task_read" })]) });

  const probe = join(dataHome, "probe");
  mkdirSync(join(probe, "server"), { recursive: true });
  mkdirSync(join(probe, "node_modules"));
  symlinkSync(join(process.cwd(), "node_modules/paseo-plugin-core"), join(probe, "node_modules/paseo-plugin-core"), "junction");
  writeFileSync(
    join(probe, "server/core.mjs"),
    `
    let calls = 0;
    const block = { guard() { calls++; return false; } };
    export default {
      hooks: { "taskbook.project.set-key": block, "taskbook.create": block },
      operations: { "probe.count": { validate() {}, execute() { return calls } } }
    };
  `,
  );
  const peer = await connectRuntime({ id: "hypnotox-probe", paseo });
  stops.push(() => peer.close());
  expect(peer.status().leader).toBe("hypnotox-taskbook");
  expect(await peer.invoke("probe.count", null)).toBe(0);
  const projectId = await inbox();
  await call(setProjectKeyRpc, { id: projectId, key: "exam" });
  expect(await call(createTaskRpc, { projectId, title: "local" })).toMatchObject({ key: "EXAM-1" });
  expect(await peer.invoke("probe.count", null)).toBe(0);
  await stop();
  expect(hooks.get("agent.open.before")).toBeUndefined();
  expect(peer.status().participants).toEqual(["hypnotox-probe"]);
});
