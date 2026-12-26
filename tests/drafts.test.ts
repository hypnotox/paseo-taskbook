import { describe, expect, it } from "vitest";
import { DraftSaves, DraftWriter, draftScopeOf, formOf, parentAfterMove, restoreFrom, type Schedule } from "../client/drafts.ts";
import { epicChoices } from "../client/epic-choices.ts";
import { taskProjectIdSchema } from "../shared/projects.ts";
import type { Draft, FormFields } from "../shared/tasks.ts";
import { USER } from "../shared/tasks.ts";
import { link, tempStores } from "./helpers.ts";

const temp = tempStores();

it("offers local epics first, then eligible meta epics, keeping a closed parent for a valid destination", async () => {
  const { store, alpha, beta, gamma, inbox } = await temp.board();
  await link(store, inbox, "prj_a");
  await link(store, inbox, "prj_b");
  const shared = await store.create({ title: "Release", kind: "epic", projectId: inbox }, USER);
  const done = await store.create({ title: "Planning", kind: "epic", projectId: inbox, status: "done" }, USER);
  const local = await store.create({ title: "Site", kind: "epic", projectId: alpha }, USER);
  const other = await store.create({ title: "Server", kind: "epic", projectId: beta }, USER);
  const items = [done, shared, other, local];
  const projects = await store.projects();
  expect(epicChoices(projects, items, alpha, null, null)).toEqual([local, shared]);
  expect(epicChoices(projects, items, beta, other.id, done.id)).toEqual([shared, done]);
  expect(epicChoices(projects, items, gamma, null, done.id)).toEqual([]);
  expect(epicChoices(projects, items, inbox, null, null)).toEqual([shared]);
  const archived = projects.map((p) => (p.id === inbox ? { ...p, archivedAt: "2026-03-04" } : p));
  expect(epicChoices(archived, items, alpha, null, done.id)).toEqual([local]);
  expect(parentAfterMove(projects, items, done.id, beta)).toBe(done.id);
  expect(parentAfterMove(projects, items, done.id, gamma)).toBeNull();
  expect(parentAfterMove(projects, items, local.id, beta)).toBeNull();
  expect(parentAfterMove(projects, [], done.id, beta)).toBe(done.id);
});

/** A project id for the client's draft logic, which needs no store. */
const PROJECT = taskProjectIdSchema.parse("tp_test");

const fields = (title: string, overrides: Partial<FormFields> = {}): FormFields => ({
  kind: "task",
  title,
  description: "",
  status: "backlog",
  projectId: PROJECT,
  parentId: null,
  ...overrides,
});

describe("drafts in the store", () => {
  it("keep an item's, a project's new task's and a project's new note's apart", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "stored", projectId: inbox }, USER);
    const own = { taskId: task.id };
    const newTask = { projectId: inbox, series: "task" as const };
    const newNote = { projectId: inbox, series: "note" as const };

    await store.saveDraft(own, fields("typed"), task.updatedAt);
    await store.saveDraft(newTask, fields("new task"), null);
    await store.saveDraft(newNote, fields("new note", { kind: "note", status: "open" }), null);
    expect((await store.draft(own))?.fields.title).toBe("typed");
    expect((await store.draft(own))?.baseUpdatedAt).toBe(task.updatedAt);
    expect((await store.draft(newTask))?.fields.title).toBe("new task");
    expect((await store.draft(newNote))?.fields.kind).toBe("note");

    await store.saveDraft(own, fields("typed more"), task.updatedAt);
    expect((await store.draft(own))?.fields.title).toBe("typed more");

    await store.clearDraft(newTask);
    expect(await store.draft(newTask)).toBeNull();
    expect(await store.draft(newNote)).not.toBeNull();
    expect(await store.draft(own)).not.toBeNull();
  });

  it("are no item changes: no push and no history", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "stored", projectId: inbox }, USER);
    let pushes = 0;
    store.onChange(() => pushes++);
    await store.saveDraft({ taskId: task.id }, fields("typed"), task.updatedAt);
    await store.clearDraft({ taskId: task.id });
    expect(pushes).toBe(0);
    expect(await store.history(task.id)).toHaveLength(1);
  });

  it("go with their item, and only exist for items that do", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "stored", projectId: inbox }, USER);
    await store.saveDraft({ taskId: task.id }, fields("typed"), task.updatedAt);
    await store.delete(task.id, USER);
    expect(await store.draft({ taskId: task.id })).toBeNull();
    await expect(store.saveDraft({ taskId: 999 }, fields("x"), null)).rejects.toThrow(/FOREIGN KEY/);
  });

  it("read back a draft saved before kinds existed", async () => {
    const { store, inbox } = await temp.board();
    temp
      .sqlite()
      .prepare("INSERT INTO drafts (board_id, series, fields, base_updated_at, saved_at) VALUES (?, 'task', ?, NULL, ?)")
      .run(
        inbox,
        JSON.stringify({ title: "old", description: "", status: "todo", projectId: inbox, tagsText: "a, b" }),
        "2026-01-01T00:00:00.000Z",
      );
    expect((await store.draft({ projectId: inbox, series: "task" }))?.fields).toEqual(fields("old", { status: "todo", projectId: inbox }));
  });
});

describe("restoring a draft in the editor", () => {
  const task = { id: 1, updatedAt: "2026-01-01T00:00:00.000Z", ...fields("stored") } as unknown as Parameters<typeof formOf>[0];
  const draft = (title: string, baseUpdatedAt: string | null): Draft => ({ fields: fields(title), baseUpdatedAt, savedAt: "x" });

  it("happens only when the draft differs from the stored item", () => {
    expect(restoreFrom(null, task)).toBeNull();
    expect(restoreFrom(draft("stored", "2026-01-01T00:00:00.000Z"), task)).toBeNull();
    expect(restoreFrom(draft("typed", "2026-01-01T00:00:00.000Z"), task)).toMatchObject({ taskChanged: false });
  });

  it("says when the item was saved since the draft was taken", () => {
    expect(restoreFrom(draft("typed", "2025-12-31T00:00:00.000Z"), task)?.taskChanged).toBe(true);
  });

  it("uses the project's scope and empty fields for a new item", () => {
    expect(draftScopeOf({ projectId: PROJECT, note: true })).toEqual({ projectId: PROJECT, series: "note" });
    expect(formOf({ projectId: PROJECT, note: true })).toEqual(fields("", { kind: "note", status: "open" }));
    expect(draftScopeOf(task)).toEqual({ taskId: 1 });
  });
});

describe("the editor's draft writer", () => {
  function writer() {
    const calls: string[] = [];
    let pending: (() => void) | null = null;
    const delays: number[] = [];
    const schedule: Schedule = (run, ms) => {
      pending = run;
      delays.push(ms);
      return () => {
        pending = null;
      };
    };
    const base = fields("stored");
    const draftWriter = new DraftWriter(
      {
        put: (put) => calls.push(`put ${put.title}`),
        clear: () => {
          calls.push("clear");
        },
      },
      schedule,
      {
        base,
        baseUpdatedAt: "t0",
        current: base,
      },
    );
    const elapse = () => {
      const run = pending;
      pending = null;
      run?.();
    };
    return { draftWriter, calls, delays, elapse };
  }

  it("writes once, 500 ms after the last edit", () => {
    const { draftWriter, calls, delays, elapse } = writer();
    draftWriter.edit(fields("s"));
    draftWriter.edit(fields("st"));
    expect(calls).toEqual([]);
    elapse();
    expect(calls).toEqual(["put st"]);
    expect(delays).toEqual([500, 500]);
  });

  it("clears when the text is typed back to the stored one", () => {
    const { draftWriter, calls, elapse } = writer();
    draftWriter.edit(fields("typed"));
    elapse();
    draftWriter.edit(fields("stored"));
    elapse();
    expect(calls).toEqual(["put typed", "clear"]);
  });

  it("writes a pending edit at once when the editor closes", () => {
    const { draftWriter, calls } = writer();
    draftWriter.edit(fields("typed"));
    draftWriter.flush();
    expect(calls).toEqual(["put typed"]);
  });

  it("clears on Save, Delete and Discard, and nothing writes the draft back after Save or Delete", async () => {
    const saved = writer();
    saved.draftWriter.edit(fields("typed"));
    await saved.draftWriter.finish();
    saved.draftWriter.edit(fields("more"));
    saved.draftWriter.flush();
    saved.elapse();
    expect(saved.calls).toEqual(["clear"]);

    const discarded = writer();
    discarded.draftWriter.edit(fields("typed"));
    discarded.draftWriter.discard();
    discarded.elapse();
    expect(discarded.calls).toEqual(["clear"]);

    // The form's Discard shows the stored item again, which may have changed since.
    const rebased = writer();
    rebased.draftWriter.edit(fields("typed"));
    rebased.draftWriter.rebase(fields("stored since"), "t1");
    rebased.elapse();
    rebased.draftWriter.edit(fields("stored since"));
    rebased.draftWriter.flush();
    expect(rebased.calls).toEqual(["clear"]);
  });
});

it("waits for the previous editor to finish clearing the same draft before reopening it", async () => {
  const saves = new DraftSaves();
  const scope = draftScopeOf({ projectId: PROJECT });
  const note = draftScopeOf({ projectId: PROJECT, note: true });
  let stored = "first";
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const save = saves.run(scope, async () => {
    await pending;
    stored = "";
  });
  const reopen = saves.beforeLoad(scope).then(() => {
    stored = "second";
  });
  await saves.beforeLoad(note);
  expect(stored).toBe("first");
  finish();
  await Promise.all([save, reopen]);
  expect(stored).toBe("second");
});

it("allows retry with the previous draft after a failed save", async () => {
  const saves = new DraftSaves();
  const scope = draftScopeOf({ projectId: PROJECT });
  const failed = saves.run(scope, async () => {
    throw new Error("offline");
  });
  const reopen = saves.beforeLoad(scope);
  await expect(failed).rejects.toThrow("offline");
  await reopen;
  await expect(saves.run(scope, async () => 1)).resolves.toBe(1);
});

it("keeps a save pending until the daemon has answered the draft clear", async () => {
  const base = fields("");
  let acknowledge = () => {};
  const pending = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const writer = new DraftWriter({ put: () => {}, clear: () => pending }, () => () => {}, { base, current: base, baseUpdatedAt: null });
  let finished = false;
  const saving = Promise.resolve(writer.finish()).then(() => {
    finished = true;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  acknowledge();
  await saving;
  expect(finished).toBe(true);
});
