import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { taskTools } from "../server/agent-tools.ts";
import type { TaskStore } from "../server/store.ts";
import { MAX_ATTACHMENT_BYTES } from "../shared/attachments.ts";
import { fakePaseo, tempStores, toolContext } from "./helpers.ts";

const temp = tempStores();

/** Calls the store's tools as a session working in project alpha (`prj_a`, `/work/alpha`), or in `cwd`. */
function tools(store: TaskStore, cwd = "/work/alpha", agentId = "a1") {
  const byName = new Map(taskTools(store).map((tool) => [tool.name, tool]));
  const context = toolContext(agentId, cwd, fakePaseo({ a2: "other session" }));
  return async (name: string, input: Record<string, unknown> = {}) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const result = await tool.execute(tool.input.parse(input), context);
    return { text: result.text ?? "", isError: result.isError === true };
  };
}

describe("task_list", () => {
  it("lists the own project's open tasks and epics, notes only when asked", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "open task" });
    await call("task_create", { title: "an epic", kind: "epic" });
    await call("task_create", { title: "an idea", kind: "note" });
    await call("task_create", { title: "finished", status: "done" });
    await call("task_create", { title: "elsewhere", project: "beta" });

    const { text } = await call("task_list");
    expect(text).toMatch(/^2 items: task\/epic, /);
    expect(text).toContain("open task");
    expect(text).toContain("an epic");
    expect(text).not.toContain("an idea");
    expect(text).not.toContain("finished");
    expect(text).not.toContain("elsewhere");

    const notes = await call("task_list", { kind: "note" });
    expect(notes.text).toMatch(/^1 item: note, .*status open/);
    expect((await call("task_list", { project: "all" })).text).toContain("elsewhere");
  });

  it("refuses a status filter that fits no listed kind", async () => {
    const call = tools(temp.open());
    const result = await call("task_list", { status: ["processed"] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/never have status processed/);
  });

  it("leaves archived items out unless asked for them", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "old one", status: "done" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    expect((await call("task_list", { status: ["done"] })).text).toMatch(/^Nothing/);
    expect((await call("task_list", { archived: true })).text).toContain("old one");
  });

  it("lists the session's own items with mine", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "mine" });
    await call("task_create", { title: "not mine" });
    await call("task_update", { key: "ALP-1", assign: "me", status: "review" });
    const { text } = await call("task_list", { mine: true });
    expect(text).toContain("mine");
    expect(text).not.toContain("not mine");
  });
});

describe("task_search", () => {
  it("finds notes and archived items in every project", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "apple note", kind: "note", project: "beta" });
    await call("task_create", { title: "apple done", status: "done", project: "global" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    const { text } = await call("task_search", { query: "apple" });
    expect(text).toMatch(/^2 items:/);
    expect(text).toContain("apple note");
    expect(text).toMatch(/apple done.*archived|archived.*apple done/);
  });
});

describe("task_read", () => {
  it("shows an epic with its progress and tasks, and a note with what it produced", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "the epic", kind: "epic" });
    await call("task_create", { title: "child", parent: "ALP-1", status: "done" });
    await call("task_create", { title: "idea", kind: "note" });
    await call("task_update", { key: "ALP-n1", produced: ["ALP-1"], status: "processed" });

    const epic = await call("task_read", { key: "ALP-1" });
    expect(epic.text).toMatch(/^ALP-1: the epic\nkind: epic/);
    expect(epic.text).toContain("progress: 1/1 done");
    expect(epic.text).toContain("ALP-2");
    const note = await call("task_read", { key: "ALP-N1" });
    expect(note.text).toContain("produced:\n- ALP-1 [backlog] the epic");
    expect((await call("task_read", { key: "ALP-2" })).text).toMatch(/epic: ALP-1/);
  });

  it("refuses a lower-case key and names an unknown one", async () => {
    const call = tools(temp.open());
    expect(await call("task_read", { key: "alp-1" })).toMatchObject({ isError: true, text: expect.stringMatching(/is not a key/) });
    expect(await call("task_read", { key: "ALP-9" })).toMatchObject({ isError: true, text: "No item ALP-9 on the board." });
  });

  it("marks an archived item", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "old", status: "done" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    expect((await call("task_read", { key: "ALP-1" })).text).toMatch(/\narchived: .*off the board/);
  });
});

describe("task_create and task_update", () => {
  it("create a note and a task in an epic, and remove the epic with parent none", async () => {
    const store = temp.open();
    const call = tools(store);
    expect((await call("task_create", { title: "idea", kind: "note" })).text).toMatch(/^Created:\nALP-n1: idea\nkind: note\nstatus: open/);
    await call("task_create", { title: "epic", kind: "epic" });
    await call("task_create", { title: "child", parent: "ALP-1" });
    expect((await store.resolve("ALP-2"))?.parentId).toBe((await store.resolve("ALP-1"))?.id);
    await call("task_update", { key: "ALP-2", parent: "none" });
    expect((await store.resolve("ALP-2"))?.parentId).toBeNull();
  });

  it("add produced keys to a note's links", async () => {
    const store = temp.open();
    const call = tools(store);
    await call("task_create", { title: "idea", kind: "note" });
    await call("task_create", { title: "one" });
    await call("task_create", { title: "two" });
    await call("task_update", { key: "ALP-n1", produced: ["ALP-1"] });
    await call("task_update", { key: "ALP-n1", produced: ["ALP-2"] });
    expect((await store.resolve("ALP-n1"))?.produced).toHaveLength(2);
  });

  it("record the agent as actor and refuse taking a held item without takeover, changing nothing", async () => {
    const store = temp.open();
    await tools(store)("task_create", { title: "held" });
    await tools(store)("task_update", { key: "ALP-1", assign: "me" });
    const other = tools(store, "/work/alpha", "a3");
    const result = await other("task_update", { key: "ALP-1", assign: "me", status: "todo" });
    expect(result.isError).toBe(true);
    expect((await store.resolve("ALP-1"))?.status).toBe("backlog");
    const [created] = await store.history((await store.resolve("ALP-1"))?.id ?? 0);
    expect(created?.actor).toEqual({ kind: "agent", agentId: "a1", title: "session a1" });

    // Handing it to another session by its agent id.
    const handed = await tools(store)("task_update", { key: "ALP-1", assign: "a2", takeover: true });
    expect(handed.text).toContain("assigned to: other session (a2)");
  });
});

describe("task_delete", () => {
  it("names the tasks an epic leaves without one", async () => {
    const call = tools(temp.open());
    await call("task_create", { title: "epic", kind: "epic" });
    await call("task_create", { title: "child", parent: "ALP-1" });
    const { text } = await call("task_delete", { key: "ALP-1" });
    expect(text).toContain("Its tasks ALP-2 now have no epic.");
  });
});

describe("task_projects", () => {
  it("counts open tasks and notes per board and marks the own project", async () => {
    const call = tools(temp.open());
    await call("task_create", { title: "one" });
    await call("task_create", { title: "two", status: "done" });
    await call("task_create", { title: "idea", kind: "note" });
    const { text } = await call("task_projects");
    expect(text).toContain("alpha (prj_a, /work/alpha): key ALP, 1 open task, 1 open note ← your project");
    expect(text).toContain("beta (prj_b, /work/beta): no items yet, 0 open tasks, 0 open notes");
    expect(text).toContain("global: key T, 0 open tasks, 0 open notes");
  });
});

describe("task_attach", () => {
  it("copies a file named relative to the cwd and lists it in task_read", async () => {
    const store = temp.open();
    const call = tools(store, temp.dir);
    await call("task_create", { title: "t", project: "global" });
    writeFileSync(join(temp.dir, "shot.png"), "png");
    const attached = await call("task_attach", { key: "T-1", path: "shot.png", name: "screen.png" });
    expect(attached.text).toMatch(/^Attached screen\.png \(3 B\) to T-1, stored at /);
    const read = await call("task_read", { key: "T-1" });
    expect(read.text).toContain("- screen.png (image/png, 3 B): ");
    expect(read.text).toContain(temp.files.attachments);
    expect((await call("task_list", { project: "global" })).text).toContain("1 attachment");
  });

  it("refuses a folder, a missing file, an oversized file and an unknown key", async () => {
    const store = temp.open();
    const call = tools(store, temp.dir);
    await call("task_create", { title: "t", project: "global" });
    const huge = join(temp.dir, "huge.bin");
    writeFileSync(huge, "");
    truncateSync(huge, MAX_ATTACHMENT_BYTES + 1);
    for (const input of [
      { key: "T-1", path: "." },
      { key: "T-1", path: "missing.png" },
      { key: "T-1", path: "huge.bin" },
      { key: "T-9", path: "huge.bin" },
    ]) {
      expect((await call("task_attach", input)).isError).toBe(true);
    }
  });
});
