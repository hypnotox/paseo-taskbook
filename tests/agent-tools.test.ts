import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { MAX_ATTACHMENT_BYTES } from "../shared/attachments.ts";
import { USER } from "../shared/tasks.ts";
import { link, paseoId, sessionTools, tempStores } from "./helpers.ts";

const temp = tempStores();

/** Calls the store's tools as a session working in `/work/alpha`, the folder linked to project alpha, or in `cwd`. */
const tools = (store: TaskStore, cwd = "/work/alpha", agentId = "a1") => sessionTools(store, { cwd, agentId });

/**
 * The same, for the session `a1` after `/pboard all`: the tests here that work across projects are
 * about listing, naming and archiving, not about confinement, which `confinement.test.ts` covers.
 */
async function widened(store: TaskStore, cwd = "/work/alpha") {
  await store.setAccess("a1", { all: true });
  return tools(store, cwd);
}

describe("task_list", () => {
  it("lists the own project's open tasks and epics, notes only when asked", async () => {
    const { store } = await temp.board();
    const call = await widened(store);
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
    const call = tools((await temp.board()).store);
    const result = await call("task_list", { status: ["processed"] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/never have status processed/);
  });

  it("leaves archived items out unless asked for them", async () => {
    const { store } = await temp.board();
    const call = tools(store);
    await call("task_create", { title: "old one", status: "done" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    expect((await call("task_list", { status: ["done"] })).text).toMatch(/^Nothing/);
    expect((await call("task_list", { archived: true })).text).toContain("old one");
  });

  it("lists the session's own items with mine", async () => {
    const { store } = await temp.board();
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
    const { store } = await temp.board();
    const call = await widened(store);
    await call("task_create", { title: "apple note", kind: "note", project: "beta" });
    await call("task_create", { title: "apple done", status: "done", project: "inbox" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    const { text } = await call("task_search", { query: "apple" });
    expect(text).toMatch(/^2 items:/);
    expect(text).toContain("apple note");
    expect(text).toMatch(/apple done.*archived|archived.*apple done/);
  });
});

describe("task_read", () => {
  it("shows an epic with its progress and tasks, and a note with what it produced", async () => {
    const { store } = await temp.board();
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
    const call = tools((await temp.board()).store);
    expect(await call("task_read", { key: "alp-1" })).toMatchObject({ isError: true, text: expect.stringMatching(/is not a key/) });
    expect(await call("task_read", { key: "ALP-9" })).toMatchObject({ isError: true, text: "No item ALP-9 on the board." });
  });

  it("marks an archived item", async () => {
    const { store } = await temp.board();
    const call = tools(store);
    await call("task_create", { title: "old", status: "done" });
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    expect((await call("task_read", { key: "ALP-1" })).text).toMatch(
      /\narchived: \S+ \(off the board and read-only; the user can restore it in the Paseo app\)\n/,
    );
  });
});

describe("task_create and task_update", () => {
  it("uses the folder's creation default only when project is omitted", async () => {
    const { store, inbox } = await temp.board();
    const call = tools(store);
    await link(store, inbox, "prj_a");
    await store.setDefaultBoard(paseoId("prj_a"), inbox);
    expect((await call("task_create", { title: "Shared", kind: "epic" })).text).toMatch(/^Created:\nT-1:/);
    expect((await call("task_create", { title: "Local", project: "current", parent: "T-1" })).text).toContain("epic: T-1 [backlog] Shared");
    expect((await call("task_list")).text).not.toContain("Shared");
    expect((await call("task_projects")).text).toContain(
      "inbox (T): meta board, 0 open tasks, 0 open notes; folders: /work/alpha · creation default",
    );
    await store.setDefaultBoard(paseoId("prj_a"), null);
    expect((await call("task_create", { title: "Local note", kind: "note" })).text).toMatch(/^Created:\nALP-n1:/);
  });

  it("requires a target in a folder with only meta boards until a default is set", async () => {
    const { store, gamma, inbox } = await temp.board();
    await link(store, gamma, "prj_gone");
    await link(store, inbox, "prj_c");
    const call = tools(store, "/work/gamma");
    expect((await call("task_create", { title: "Where?" })).isError).toBe(true);
    expect((await call("task_create", { title: "Here", project: "T" })).text).toMatch(/^Created:\nT-1:/);
    await store.setDefaultBoard(paseoId("prj_c"), inbox);
    expect((await call("task_create", { title: "Next" })).text).toMatch(/^Created:\nT-2:/);
    expect((await call("task_projects")).text).toContain("creation default");
  });

  it("create a note and a task in an epic, and remove the epic with parent none", async () => {
    const { store } = await temp.board();
    const call = tools(store);
    expect((await call("task_create", { title: "idea", kind: "note" })).text).toMatch(/^Created:\nALP-n1: idea\nkind: note\nstatus: open/);
    await call("task_create", { title: "epic", kind: "epic" });
    await call("task_create", { title: "child", parent: "ALP-1" });
    expect((await store.resolve("ALP-2"))?.parentId).toBe((await store.resolve("ALP-1"))?.id);
    await call("task_update", { key: "ALP-2", parent: "none" });
    expect((await store.resolve("ALP-2"))?.parentId).toBeNull();
  });

  it("add produced keys to a note's links, also when updates overlap", async () => {
    const { store } = await temp.board();
    const call = tools(store);
    await call("task_create", { title: "idea", kind: "note" });
    await call("task_create", { title: "one" });
    await call("task_create", { title: "two" });
    await call("task_create", { title: "three" });
    await call("task_update", { key: "ALP-n1", produced: ["ALP-1"] });
    const [first, second] = await Promise.all([
      call("task_update", { key: "ALP-n1", produced: ["ALP-2"] }),
      call("task_update", { key: "ALP-n1", produced: ["ALP-3"] }),
    ]);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect((await store.resolve("ALP-n1"))?.produced).toHaveLength(3);
  });

  it("leaves the assignee unchanged when an update fails validation", async () => {
    const { store } = await temp.board();
    const call = tools(store);
    await call("task_create", { title: "task" });
    const task = await store.resolve("ALP-1");
    const failed = await call("task_update", { key: "ALP-1", assign: "me", status: "processed" });
    expect(failed.isError).toBe(true);
    expect((await store.resolve("ALP-1"))?.assignee).toBeNull();
    expect(await store.history(task?.id ?? 0)).toHaveLength(1);

    // Unassigning fails atomically with an invalid field change too.
    await call("task_update", { key: "ALP-1", assign: "me" });
    const failedUnassign = await call("task_update", { key: "ALP-1", assign: "none", status: "processed" });
    expect(failedUnassign.isError).toBe(true);
    expect((await store.resolve("ALP-1"))?.assignee?.agentId).toBe("a1");
  });

  it("record the agent as actor and refuse taking a held item without takeover, changing nothing", async () => {
    const { store } = await temp.board();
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
    const call = tools((await temp.board()).store);
    await call("task_create", { title: "epic", kind: "epic" });
    await call("task_create", { title: "child", parent: "ALP-1" });
    const { text } = await call("task_delete", { key: "ALP-1" });
    expect(text).toContain("Its tasks ALP-2 now have no epic.");
  });
});

describe("the project argument", () => {
  it("takes a current or former key as typed, a name in any case, and current", async () => {
    const { store, beta } = await temp.board();
    const call = await widened(store);
    await store.setProjectKey(beta, "BX");
    await call("task_create", { title: "by key", project: "BX" });
    await call("task_create", { title: "by former key", project: "BET" });
    await call("task_create", { title: "by name", project: "BeTa" });
    await call("task_create", { title: "own", project: "current" });
    expect((await store.list()).map((task) => task.key).sort()).toEqual(["ALP-1", "BX-1", "BX-2", "BX-3"]);
    expect((await call("task_list", { project: "BX" })).text).toMatch(/^3 items: task\/epic, project beta, /);
    expect((await call("task_search", { query: "by", project: " beta " })).text).toMatch(/^3 items: "by" in project beta/);
  });

  it("prefers a key to a name that reads the same", async () => {
    const { store, beta } = await temp.board();
    await store.renameProject(beta, "ALP");
    const call = await widened(store);
    expect((await call("task_create", { title: "t", project: "ALP" })).text).toMatch(/^Created:\nALP-1: t/);
    expect((await call("task_create", { title: "t", project: "alp" })).text).toMatch(/^Created:\nBET-1: t/);
  });

  it("names the projects by name and key for anything else: an id, a Paseo id, a path, a lower-case key, global", async () => {
    const { store, alpha } = await temp.board();
    const call = await widened(store);
    for (const project of [alpha, "prj_a", "/work/alpha", "bet", "global", "none", "nowhere"]) {
      const result = await call("task_create", { title: "t", project });
      expect(result.isError).toBe(true);
      expect(result.text).toBe(
        `No project "${project}". Name a project by its key or name. Projects: alpha (ALP), beta (BET), gamma (GAM), inbox (T).`,
      );
    }
    expect((await call("task_update", { key: "T-1", project: "prj_b" })).isError).toBe(true);
    expect(await store.list()).toEqual([]);
    expect((await store.projects()).map((project) => project.name)).toEqual(["alpha", "beta", "gamma", "inbox"]);
  });

  it("allows all for listing and searching only", async () => {
    const { store } = await temp.board();
    const call = await widened(store);
    await call("task_create", { title: "here" });
    await call("task_create", { title: "there", project: "beta" });
    expect((await call("task_list", { project: "all" })).text).toMatch(/^2 items: task\/epic, all projects/);
    expect((await call("task_search", { query: "e", project: "ALL" })).text).toMatch(/^2 items/);
    for (const refused of [
      await call("task_create", { title: "t", project: "all" }),
      await call("task_update", { key: "ALP-1", project: "all" }),
    ]) {
      expect(refused).toEqual({ isError: true, text: 'An item belongs to one project, not "all".' });
    }
  });

  it("reads an upper-case word as the project with that key, when there is one", async () => {
    const { store } = await temp.board();
    const call = await widened(store);
    await call("task_create", { title: "here" });
    // A one-word name starting "All" is suggested the key ALL.
    const alloy = await store.createProject({ name: "Alloy" });
    expect(alloy.key).toBe("ALL");
    await call("task_create", { title: "there", project: "ALL" });
    expect((await call("task_list", { project: "ALL" })).text).toMatch(/^1 item: task\/epic, project Alloy/);
    expect((await call("task_list", { project: "all" })).text).toMatch(/^2 items: task\/epic, all projects/);
  });

  it("never prints a project's id", async () => {
    const { store, alpha, beta } = await temp.board();
    const call = await widened(store);
    const created = await call("task_create", { title: "t" });
    expect(created.text).toContain("\nproject: alpha (ALP)\n");
    const moved = await call("task_update", { key: "ALP-1", project: "beta" });
    expect(moved.text).toContain("\nproject: beta (BET)\n");
    const texts = [
      created,
      moved,
      await call("task_read", { key: "BET-1" }),
      await call("task_list", { project: "all" }),
      await call("task_projects"),
    ];
    for (const { text } of texts) {
      for (const id of [alpha, beta, "prj_a", "prj_b"]) expect(text).not.toContain(id);
    }
    expect((await call("task_list", { project: "all" })).text).toContain("project: beta");
  });

  it("fails for current in a session without a project, by cause, and takes a named project once the session has the grant", async () => {
    const { store, gamma } = await temp.board();
    await link(store, gamma, "prj_gone");
    const unlinked = tools(store, "/work/gamma");
    const noLink = await unlinked("task_list");
    expect(noLink.isError).toBe(true);
    expect(noLink.text).toMatch(/^This session's folder has no project board\. The user can create one in the Paseo app\./);
    expect(noLink.text).toContain("/pboard all");

    const outside = tools(store, "/tmp/scratch");
    const noFolder = await outside("task_create", { title: "t" });
    expect(noFolder.isError).toBe(true);
    expect(noFolder.text).toMatch(/^Your cwd \/tmp\/scratch is in no Paseo project, so this session has no task project\./);
    expect(await store.list()).toEqual([]);
    // Such a session can hold nothing, so `mine` gets the same answer.
    expect((await outside("task_list", { mine: true })).text).toBe(noFolder.text);

    await store.setAccess("a1", { all: true });
    const unnamed = await outside("task_create", { title: "t" });
    expect(unnamed.isError).toBe(true);
    expect(unnamed.text).toMatch(/^Your cwd \/tmp\/scratch is in no Paseo project, so this session has no task project\./);
    expect(unnamed.text).toContain("task_projects lists them");
    expect((await outside("task_create", { title: "named", project: "gamma" })).text).toMatch(/^Created:\nGAM-1: named/);
  });

  it("creates no project, whatever is named", async () => {
    const store = temp.open();
    const call = await widened(store);
    const result = await call("task_create", { title: "t", project: "alpha" });
    expect(result).toEqual({
      isError: true,
      text: 'No project "alpha". Name a project by its key or name. There are no projects yet; the user creates them in the Paseo app.',
    });
    expect((await call("task_create", { title: "t" })).isError).toBe(true);
    expect(await store.projects()).toEqual([]);
  });
});

describe("task_projects", () => {
  it("lists the projects with key, counts and linked folders, and marks the session's own", async () => {
    const { store, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    await link(store, inbox, "prj_gone");
    const call = await widened(store);
    await call("task_create", { title: "one" });
    await call("task_create", { title: "two", status: "done" });
    await call("task_create", { title: "idea", kind: "note" });
    const { text } = await call("task_projects");
    expect(text.split("\n")).toEqual([
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha ← your project · creation default",
      "beta (BET): project board, 0 open tasks, 0 open notes; folders: /work/beta",
      "gamma (GAM): project board, 0 open tasks, 0 open notes; folders: /work/gamma",
      "inbox (T): meta board, 0 open tasks, 0 open notes; folders: /work/alpha, /work/beta, a folder Paseo does not list",
    ]);
  });

  it("says why a session has no project", async () => {
    const { store, gamma } = await temp.board();
    await link(store, gamma, "prj_gone");
    await store.setAccess("a1", { all: true });
    const unlinked = (await tools(store, "/work/gamma")("task_projects")).text.split("\n");
    expect(unlinked).toHaveLength(6);
    expect(unlinked.join("\n")).not.toContain("your project");
    expect(unlinked[4]).toContain("No accessible creation default");
    expect(unlinked[5]).toBe("This session's folder has no project board. The user can create one in the Paseo app.");
    const outside = (await tools(store, "/tmp/scratch")("task_projects")).text.split("\n");
    expect(outside[5]).toBe("Your cwd /tmp/scratch is in no Paseo project, so this session has no task project.");
  });

  it("says when there is no project at all", async () => {
    const { text } = await (await widened(temp.open()))("task_projects");
    expect(text.split("\n")).toEqual([
      "There are no projects yet; the user creates them in the Paseo app.",
      "This session's folder has no project board. The user can create one in the Paseo app.",
    ]);
  });
});

describe("task_attach", () => {
  it("copies a file named relative to the cwd and lists it in task_read", async () => {
    const { store } = await temp.board();
    const call = await widened(store, temp.dir);
    await call("task_create", { title: "t", project: "inbox" });
    writeFileSync(join(temp.dir, "shot.png"), "png");
    const attached = await call("task_attach", { key: "T-1", path: "shot.png", name: "screen.png" });
    expect(attached.text).toMatch(/^Attached screen\.png \(3 B\) to T-1, stored at /);
    const read = await call("task_read", { key: "T-1" });
    expect(read.text).toContain("- screen.png (image/png, 3 B): ");
    expect(read.text).toContain(temp.files.attachments);
    expect((await call("task_list", { project: "inbox" })).text).toContain("1 attachment");
  });

  it("refuses a folder, a missing file, an oversized file and an unknown key", async () => {
    const { store } = await temp.board();
    const call = await widened(store, temp.dir);
    await call("task_create", { title: "t", project: "inbox" });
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

describe("an archived item", () => {
  const readOnly = (key: string) => `${key} is archived and read-only until it is restored; the user can restore it in the Paseo app.`;

  /**
   * The session's project alpha with a task `ALP-1` the user archived while it was in Todo, a done
   * task `ALP-2` the automatic archive took while the session held it, an epic `ALP-3`, a task
   * `ALP-4` and a note `ALP-n1` on the board, and a note `ALP-n2` the user archived while open.
   */
  async function archivedItems() {
    const board = await temp.board();
    const { store } = board;
    const call = tools(store);
    await call("task_create", { title: "shelved", status: "todo" });
    await call("task_create", { title: "finished", status: "done" });
    await call("task_create", { title: "epic", kind: "epic" });
    await call("task_create", { title: "current" });
    await call("task_create", { title: "idea", kind: "note" });
    await call("task_create", { title: "old idea", kind: "note" });
    await call("task_update", { key: "ALP-2", assign: "me" });
    writeFileSync(join(temp.dir, "shot.png"), "png");
    await call("task_attach", { key: "ALP-1", path: join(temp.dir, "shot.png") });
    for (const key of ["ALP-1", "ALP-n2"]) await store.archiveItem((await store.resolve(key))?.id ?? 0, USER);
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    return { ...board, call };
  }

  const written = () => {
    const db = temp.sqlite();
    return [db.prepare("SELECT count(*) AS n FROM events").get()?.n, db.prepare("SELECT count(*) AS n FROM items").get()?.n];
  };

  it("is listed with archived in any status, found by search and read by key, and left out of the board's lists", async () => {
    const { call } = await archivedItems();
    expect((await call("task_list", { status: ["todo", "done"] })).text).toMatch(/^Nothing/);
    expect((await call("task_list", { mine: true, status: ["done"] })).text).toMatch(/^Nothing/);

    const archived = await call("task_list", { archived: true });
    expect(archived.text).toMatch(/^2 items: archived, task\/epic, project alpha, status any\n/);
    expect(archived.text).toMatch(/ALP-1 \[todo\] shelved .* archived \d{4}-\d\d-\d\d/);
    expect(archived.text).toMatch(/ALP-2 \[done\] finished .* archived /);
    expect((await call("task_list", { archived: true, status: ["todo"] })).text).toMatch(/^1 item: .*\nALP-1 /);
    expect((await call("task_list", { archived: true, kind: "note" })).text).toMatch(/^1 item: .*\nALP-n2 \[open\] \(note\) old idea/);

    expect((await call("task_search", { query: "shelved" })).text).toMatch(/ALP-1 \[todo\] shelved .* archived /);
    const read = await call("task_read", { key: "ALP-1" });
    expect(read.isError).toBe(false);
    expect(read.text).toMatch(/^ALP-1: shelved\nkind: task\nstatus: todo\narchived: \S+ \(off the board and read-only; /);
    expect(read.text).toContain("shot.png");
  });

  it("refuses every change, take and delete from the tools, saying that the user can restore it, and changes nothing", async () => {
    const { store, call } = await archivedItems();
    const before = written();
    const attempts: [string, Record<string, unknown>, string][] = [
      ["task_update", { key: "ALP-1", title: "renamed" }, "ALP-1"],
      ["task_update", { key: "ALP-1", description: "more" }, "ALP-1"],
      ["task_update", { key: "ALP-1", status: "in_progress" }, "ALP-1"],
      ["task_update", { key: "ALP-1", status: "done" }, "ALP-1"],
      ["task_update", { key: "ALP-1", kind: "epic" }, "ALP-1"],
      ["task_update", { key: "ALP-1", parent: "ALP-3" }, "ALP-1"],
      ["task_update", { key: "ALP-1", assign: "me" }, "ALP-1"],
      ["task_update", { key: "ALP-1", assign: "me", status: "in_progress" }, "ALP-1"],
      ["task_update", { key: "ALP-1", assign: "a2", takeover: true }, "ALP-1"],
      ["task_update", { key: "ALP-2", status: "review" }, "ALP-2"],
      ["task_update", { key: "ALP-2", assign: "none" }, "ALP-2"],
      ["task_update", { key: "ALP-n2", produced: ["ALP-4"], status: "processed" }, "ALP-n2"],
      ["task_update", { key: "ALP-n2", assign: "me" }, "ALP-n2"],
      ["task_attach", { key: "ALP-1", path: join(temp.dir, "shot.png") }, "ALP-1"],
      ["task_delete", { key: "ALP-1" }, "ALP-1"],
      ["task_delete", { key: "ALP-2" }, "ALP-2"],
    ];
    for (const [tool, input, named] of attempts) {
      const refused = await call(tool, input);
      expect([tool, input, refused]).toEqual([tool, input, { isError: true, text: readOnly(named) }]);
    }
    expect(written()).toEqual(before);

    // Moving one needs the grant to name another project, and is refused all the same.
    await store.setAccess("a1", { all: true });
    expect(await call("task_update", { key: "ALP-1", project: "beta" })).toEqual({ isError: true, text: readOnly("ALP-1") });
    expect((await store.resolve("ALP-1"))?.key).toBe("ALP-1");
  });

  it("can still be named by an item on the board, and takes changes again once the user restored it", async () => {
    const { store, call } = await archivedItems();
    // Naming an archived item changes the item that names it, not the archived one.
    expect((await call("task_update", { key: "ALP-n1", produced: ["ALP-1"], status: "processed" })).text).toContain(
      "- ALP-1 [todo] shelved",
    );

    await store.restore((await store.resolve("ALP-1"))?.id ?? 0, USER);
    const taken = await call("task_update", { key: "ALP-1", assign: "me", status: "in_progress" });
    expect(taken.text).toMatch(/^Updated:\nALP-1: shelved\nkind: task\nstatus: in_progress\nproject: /);
    expect(taken.text).toContain("assigned to: you");
  });
});

describe("an archived project", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const item = (key: string) => `${key} is in the archived project beta; the user can restore the project in the Paseo app.`;
  const PROJECT = "The project beta is archived; the user can restore it in the Paseo app.";

  /**
   * A board whose project beta holds an epic `BET-1`, a task `BET-2`, a note `BET-n1` and an
   * archived task `BET-3`, and is then archived. Alpha, the calling session's own project, holds a
   * task `ALP-1` and a note `ALP-n1` that produced `BET-2`. The session has the grant, which an
   * archived project is out of reach of all the same.
   */
  async function archivedBeta() {
    const board = await temp.board();
    const call = await widened(board.store);
    await call("task_create", { title: "beta epic", kind: "epic", project: "beta" });
    await call("task_create", { title: "beta task", project: "beta" });
    await call("task_create", { title: "beta note", kind: "note", project: "beta" });
    await call("task_create", { title: "beta done", status: "done", project: "beta" });
    await call("task_create", { title: "alpha task" });
    await call("task_create", { title: "alpha note", kind: "note" });
    await call("task_update", { key: "ALP-n1", produced: ["BET-2"] });
    await call("task_update", { key: "BET-2", assign: "me" });
    await board.store.archive(new Date(Date.now() + 15 * DAY), 14);
    await board.store.archiveProject(board.beta, USER);
    return { ...board, call };
  }

  const written = () => {
    const db = temp.sqlite();
    return [db.prepare("SELECT count(*) AS n FROM events").get()?.n, db.prepare("SELECT count(*) AS n FROM items").get()?.n];
  };

  it("is left out of task_list, task_search, task_projects and the all scope", async () => {
    const { call } = await archivedBeta();
    const listings = [
      await call("task_list", { project: "all" }),
      await call("task_list", { project: "all", kind: "note" }),
      await call("task_list", { project: "all", archived: true }),
      await call("task_list", { mine: true }),
      await call("task_search", { query: "epic" }),
      await call("task_search", { query: "task", project: "all" }),
      await call("task_projects"),
    ];
    for (const { text, isError } of listings) {
      expect(isError).toBe(false);
      expect(text).not.toMatch(/beta|BET/);
    }
    expect(listings[0]?.text).toMatch(/^1 item: task\/epic, all projects/);
    expect(listings[4]?.text).toMatch(/^Nothing/);
    expect(listings[6]?.text.split("\n")).toHaveLength(3);
  });

  it("cannot be named as a project, by key, former key or name, in any tool that takes one", async () => {
    const { store, beta, call } = await archivedBeta();
    await store.restoreProject(beta);
    await store.setProjectKey(beta, "BX");
    await store.archiveProject(beta, USER);
    const before = written();
    for (const project of ["BX", "BET", "Beta"]) {
      for (const refused of [
        await call("task_list", { project }),
        await call("task_search", { query: "task", project }),
        await call("task_create", { title: "new", project }),
        await call("task_update", { key: "ALP-1", project }),
        await call("task_update", { key: "ALP-1", project, assign: "me" }),
      ]) {
        expect(refused).toEqual({ isError: true, text: PROJECT });
      }
    }
    expect(written()).toEqual(before);
    // The unknown-project error lists only the projects an agent can name.
    expect((await call("task_list", { project: "nowhere" })).text).toBe(
      'No project "nowhere". Name a project by its key or name. Projects: alpha (ALP), gamma (GAM), inbox (T).',
    );
  });

  it("answers a key of one of its items with its name, in every tool that takes a key, and changes nothing", async () => {
    const { store, beta, call } = await archivedBeta();
    writeFileSync(join(temp.dir, "shot.png"), "png");
    const before = written();
    const attempts: [string, Record<string, unknown>, string][] = [
      ["task_read", { key: "BET-1" }, "BET-1"],
      ["task_read", { key: "BET-N1" }, "BET-N1"],
      ["task_read", { key: "BET-3" }, "BET-3"],
      ["task_update", { key: "BET-2", status: "review" }, "BET-2"],
      ["task_update", { key: "BET-2", assign: "me", takeover: true }, "BET-2"],
      ["task_update", { key: "BET-2", project: "alpha" }, "BET-2"],
      ["task_delete", { key: "BET-2" }, "BET-2"],
      ["task_attach", { key: "BET-2", path: join(temp.dir, "shot.png") }, "BET-2"],
      ["task_create", { title: "child", parent: "BET-1" }, "BET-1"],
      ["task_update", { key: "ALP-1", parent: "BET-1" }, "BET-1"],
      ["task_update", { key: "ALP-n1", produced: ["BET-1"], status: "processed" }, "BET-1"],
    ];
    for (const [tool, input, named] of attempts) {
      const refused = await call(tool, input);
      expect([tool, refused.isError]).toEqual([tool, true]);
      expect(refused.text).toBe(item(named));
    }
    expect(written()).toEqual(before);
    expect((await store.resolve("ALP-n1"))?.status).toBe("open");

    await store.restoreProject(beta);
    expect((await call("task_read", { key: "BET-3" })).text).toMatch(/^BET-3: beta done\n.*\n.*\narchived: /);
    // Archiving released the item the session held, for good.
    expect((await call("task_read", { key: "BET-2" })).text).toContain("assigned to: nobody");
  });

  it("leaves a session in one of its folders without a project, named with what the user can do", async () => {
    const { store, call: fromAlpha } = await archivedBeta();
    const reason = "This session's folder is linked to the archived project beta. The user can restore it in the Paseo app.";
    // Without an access beyond its own project, every tool answers with the cause, and with what the user can do.
    const confined = tools(store, "/work/beta/src", "a3");
    const answer = `${reason} Without a project of its own or added projects, this session can reach and hold no item. The user can widen it to a project by typing /pboard KEY, or to every project by typing /pboard all, or hand it an item by typing /ptask KEY; you cannot run these commands.`;
    for (const refused of [await confined("task_list"), await confined("task_create", { title: "new" })]) {
      expect(refused).toEqual({ isError: true, text: answer });
    }
    expect(await confined("task_projects")).toEqual({ isError: false, text: answer });

    // With the grant, only a new item needs a project named.
    const call = tools(store, "/work/beta/src");
    expect(await call("task_create", { title: "new" })).toEqual({
      isError: true,
      text: `${reason} No accessible creation default. Pass a board key as project. task_projects lists them.`,
    });
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha",
      "gamma (GAM): project board, 0 open tasks, 0 open notes; folders: /work/gamma",
      "inbox (T): meta board, 0 open tasks, 0 open notes; no linked folder",
      "No accessible creation default. Pass a board key as project to task_create.",
      reason,
    ]);
    // Another project still works by name.
    expect((await call("task_list", { project: "alpha" })).text).toMatch(/^1 item/);
    expect((await fromAlpha("task_projects")).text).toContain("← your project · creation default");
  });
});
