import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { OWN_ONLY } from "../shared/projects.ts";
import { USER } from "../shared/tasks.ts";
import { paseoId, session, sessionTools, tempStores } from "./helpers.ts";

/*
 * The confinement table of `docs/topics/agents.md`, row by row: a session in its own project, a session without a
 * project for each cause, and a session with the grant from `/pboard all`. The calling session is
 * `a1` in `/work/alpha` unless a test says otherwise.
 */

const temp = tempStores();

const WIDEN = "The user can widen this session to every project by typing /pboard all; you cannot run that command.";
/** What a session in alpha is told about another project's item it does not hold. */
const outside = (key: string) =>
  `${key} is in the project beta (BET), outside this session's project alpha (ALP). ` +
  `The user can hand it to this session by typing /ptask ${key}, or widen this session to every project by typing /pboard all; you cannot run either command.`;
/** What a session in alpha is told about a project argument that names another project. */
const otherProject = (named: string) => `This session works on its own project, alpha (ALP), and not on ${named}. ${WIDEN}`;
const HELD_ONLY = `Without a project, the task tools reach only the items this session holds: task_list with mine lists them, and the user can hand one over by typing /ptask KEY. ${WIDEN}`;

/**
 * The board every test starts from, written as the user:
 * - alpha: task `ALP-1`, note `ALP-n1` that produced `ALP-1` and `BET-2`;
 * - beta: epic `BET-1` with the tasks `BET-2` and `BET-3`, note `BET-n1`, and `BET-4`, which was
 *   `ALP-2` before it moved. The session `a1` holds `BET-3`.
 */
async function board() {
  const projects = await temp.board();
  const { store, alpha, beta } = projects;
  const alphaTask = await store.create({ title: "alpha task", projectId: alpha }, USER);
  const moved = await store.create({ title: "moved away", projectId: alpha }, USER);
  const alphaNote = await store.create({ title: "alpha note", kind: "note", projectId: alpha }, USER);
  const epic = await store.create({ title: "beta epic", kind: "epic", projectId: beta }, USER);
  const betaTask = await store.create({ title: "beta task", projectId: beta, parentId: epic.id }, USER);
  const held = await store.create({ title: "beta held", projectId: beta, parentId: epic.id }, USER);
  await store.create({ title: "beta note", kind: "note", projectId: beta }, USER);
  await store.update(moved.id, { projectId: beta }, USER);
  await store.update(alphaNote.id, { produced: [alphaTask.id, betaTask.id] }, USER);
  await store.assign(held.id, session("a1"), false, USER);
  return projects;
}

/** How many events and items the database holds: unchanged after a refused call. */
const written = () => {
  const db = temp.sqlite();
  return [db.prepare("SELECT count(*) AS n FROM events").get()?.n, db.prepare("SELECT count(*) AS n FROM items").get()?.n];
};

/** A file to attach. */
function screenshot(): string {
  const path = join(temp.dir, "shot.png");
  writeFileSync(path, "png");
  return path;
}

/** The three causes a session has no project, each as an arrangement of the board and the folder the session works in. */
const CAUSES = [
  {
    cause: "its folder is in no Paseo project",
    arrange: async () => "/tmp/scratch",
    reason: "Your cwd /tmp/scratch is in no Paseo project, so this session has no task project.",
  },
  {
    cause: "its folder's Paseo project has no link",
    arrange: async (store: TaskStore) => {
      await store.unlinkProject(paseoId("prj_c"));
      return "/work/gamma";
    },
    reason: "This session's folder is linked to no task project; the user can link it or create a project in the Paseo app.",
  },
  {
    cause: "its folder's project is archived",
    arrange: async (store: TaskStore, gamma: Parameters<TaskStore["archiveProject"]>[0]) => {
      await store.archiveProject(gamma, USER);
      return "/work/gamma";
    },
    reason:
      "This session's folder is linked to the archived project gamma; the user can restore it or link the folder to another project in the Paseo app.",
  },
] as const;

describe("a session in its own project, without the grant", () => {
  it("lists its project; mine lists the items it holds in every project; all and other projects are refused", async () => {
    const call = sessionTools((await board()).store);
    const own = await call("task_list");
    expect(own.text).toMatch(/^1 item: task\/epic, project alpha, /);
    expect(own.text).toContain("ALP-1");
    expect((await call("task_list", { project: "ALP" })).text).toMatch(/^1 item: /);

    const mine = await call("task_list", { mine: true });
    expect(mine.text).toMatch(/^1 item: assigned to you, /);
    expect(mine.text).toContain("BET-3 [backlog] beta held");

    expect(await call("task_list", { project: "all" })).toEqual({ isError: true, text: otherProject("all projects") });
    for (const project of ["beta", "BET", "inbox"]) {
      const refused = await call("task_list", { project });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(WIDEN);
    }
    expect((await call("task_list", { project: "beta" })).text).toBe(otherProject("beta (BET)"));
  });

  it("searches its project and the items it holds elsewhere, and nothing else", async () => {
    const call = sessionTools((await board()).store);
    const found = await call("task_search", { query: "task" });
    expect(found.text).toMatch(/^1 item: "task" in project alpha and the items you hold in other projects/);
    expect(found.text).toContain("ALP-1");
    const held = await call("task_search", { query: "beta" });
    expect(held.text).toMatch(/^1 item: /);
    expect(held.text).toContain("BET-3");
    expect(held.text).not.toMatch(/beta epic|beta task|beta note/);
    expect(await call("task_search", { query: "beta", project: "all" })).toEqual({ isError: true, text: otherProject("all projects") });
    expect(await call("task_search", { query: "beta", project: "beta" })).toEqual({ isError: true, text: otherProject("beta (BET)") });
  });

  it("reads, updates, deletes and attaches to accessible items only, and changes nothing for the others", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    const file = screenshot();
    const before = written();
    for (const [tool, input] of [
      ["task_read", { key: "BET-2" }],
      ["task_update", { key: "BET-2", status: "todo" }],
      // An attached ticket of another project's item tells the agent to take it: refused like any other.
      ["task_update", { key: "BET-2", assign: "me", status: "in_progress" }],
      ["task_delete", { key: "BET-2" }],
      ["task_attach", { key: "BET-2", path: file }],
    ] as const) {
      expect([tool, await call(tool, input)]).toEqual([tool, { isError: true, text: outside("BET-2") }]);
    }
    expect((await call("task_read", { key: "BET-n1" })).text).toBe(outside("BET-n1"));
    expect(written()).toEqual(before);

    expect((await call("task_read", { key: "ALP-1" })).text).toMatch(/^ALP-1: alpha task/);
    expect((await call("task_update", { key: "ALP-1", status: "todo" })).isError).toBe(false);
    expect((await call("task_attach", { key: "ALP-1", path: file })).isError).toBe(false);
    expect((await call("task_delete", { key: "ALP-1" })).text).toMatch(/^Deleted ALP-1/);
  });

  it("creates in its own project only", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    expect((await call("task_create", { title: "new" })).text).toMatch(/^Created:\nALP-3: new/);
    expect((await call("task_create", { title: "new", project: "alpha" })).text).toMatch(/^Created:\nALP-4: new/);
    const before = written();
    expect(await call("task_create", { title: "new", project: "beta" })).toEqual({ isError: true, text: otherProject("beta (BET)") });
    expect(written()).toEqual(before);
  });

  it("moves an accessible item into its own project only", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    const before = written();
    expect(await call("task_update", { key: "ALP-1", project: "beta" })).toEqual({ isError: true, text: otherProject("beta (BET)") });
    expect(await call("task_update", { key: "BET-2", project: "current" })).toEqual({ isError: true, text: outside("BET-2") });
    expect(written()).toEqual(before);
    // The item it holds in beta comes over.
    expect((await call("task_update", { key: "BET-3", project: "current" })).text).toMatch(/^Updated:\nALP-3: beta held/);
  });

  it("takes only accessible items as parent and produced", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    const before = written();
    for (const refused of [
      await call("task_create", { title: "child", parent: "BET-1" }),
      await call("task_update", { key: "ALP-1", parent: "BET-1" }),
      await call("task_update", { key: "ALP-n1", produced: ["BET-1"], status: "processed" }),
    ]) {
      expect(refused).toEqual({ isError: true, text: outside("BET-1") });
    }
    expect(written()).toEqual(before);
    // A held item is accessible, so a note can name it.
    expect((await call("task_update", { key: "ALP-n1", produced: ["BET-3"] })).isError).toBe(false);
  });

  it("is shown its own project only by task_projects, and told how the others open", async () => {
    const call = sessionTools((await board()).store);
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): 1 open task, 1 open note; folders: /work/alpha ← your project",
      `Other projects are not listed: this session works on its own project. ${WIDEN}`,
    ]);
  });

  it("can name only its own project, which the unknown-project error lists", async () => {
    const call = sessionTools((await board()).store);
    expect(await call("task_list", { project: "nowhere" })).toEqual({
      isError: true,
      text: `No project "nowhere" that this session can name: it works on its own project, alpha (ALP). ${WIDEN}`,
    });
  });

  it("is told that an item named by a former key moved, and where it is now", async () => {
    const call = sessionTools((await board()).store);
    expect(await call("task_read", { key: "ALP-2" })).toEqual({
      isError: true,
      text:
        "ALP-2 was moved and is now BET-4 in the project beta (BET), outside this session's project alpha (ALP). " +
        "The user can hand it to this session by typing /ptask BET-4, or widen this session to every project by typing /pboard all; you cannot run either command.",
    });
  });

  it("sees an inaccessible relation by key only", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    // A note in its project that produced an item of another project.
    const note = (await call("task_read", { key: "ALP-n1" })).text;
    expect(note).toContain("- ALP-1 [backlog] alpha task");
    expect(note.split("\n")).toContain("- BET-2");
    expect(note).not.toContain("beta task");
    // The item it holds in another project: its epic there.
    const held = (await call("task_read", { key: "BET-3" })).text;
    expect(held.split("\n")).toContain("epic: BET-1");
    expect(held).not.toContain("beta epic");
    // An epic it holds there: the task it does not hold, and the one it holds.
    const epic = await store.resolve("BET-1");
    await store.assign(epic?.id ?? 0, session("a1"), false, USER);
    const tasks = (await call("task_read", { key: "BET-1" })).text.split("\n");
    expect(tasks).toContain("- BET-2");
    expect(tasks).toContain("- BET-3 [backlog] beta held");
  });
});

describe("an item a session holds in another project", () => {
  it("is read, changed, attached to and deleted without the grant", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    expect((await call("task_read", { key: "BET-3" })).text).toMatch(/^BET-3: beta held\n.*\n.*\nproject: beta \(BET\)/);
    const updated = await call("task_update", { key: "BET-3", status: "review", description: "done here" });
    expect(updated.text).toMatch(/^Updated:\nBET-3: beta held\nkind: task\nstatus: review/);
    expect((await call("task_attach", { key: "BET-3", path: screenshot() })).text).toMatch(/^Attached shot\.png \(3 B\) to BET-3/);
    expect((await call("task_delete", { key: "BET-3" })).text).toMatch(/^Deleted BET-3/);
    expect(await store.resolve("BET-3")).toBeNull();
  });

  it("is moved into the session's own project", async () => {
    const { store, alpha } = await board();
    const call = sessionTools(store);
    expect((await call("task_update", { key: "BET-3", project: "alpha" })).text).toContain("\nproject: alpha (ALP)\n");
    expect((await store.resolve("BET-3"))?.projectId).toBe(alpha);
  });

  it("is released, and is out of reach from then on", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    expect((await call("task_update", { key: "BET-3", assign: "none" })).text).toContain("assigned to: nobody");
    expect(await call("task_read", { key: "BET-3" })).toEqual({ isError: true, text: outside("BET-3") });
  });

  it("is one the user handed over with /ptask or assigned in the app, which need no grant", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    // `/ptask BET-2` in the session: the app's claim, as the user.
    await store.claim("BET-2", session("a1"), false, USER);
    expect((await call("task_read", { key: "BET-2" })).text).toMatch(/^BET-2: beta task\nkind: task\nstatus: in_progress/);
    expect((await call("task_update", { key: "BET-2", status: "review" })).isError).toBe(false);
    // Assigned to the session in the app.
    const note = await store.resolve("BET-n1");
    await store.assign(note?.id ?? 0, session("a1"), false, USER);
    expect((await call("task_read", { key: "BET-n1" })).text).toMatch(/^BET-n1: beta note/);
  });
});

describe.each(CAUSES)("a session without a project because $cause, without the grant", ({ arrange, reason }) => {
  const answer = `${reason} ${HELD_ONLY}`;

  async function stranded() {
    const projects = await board();
    const cwd = await arrange(projects.store, projects.gamma);
    return { ...projects, call: sessionTools(projects.store, { cwd }) };
  }

  it("gets one answer from every tool, and changes nothing", async () => {
    const { call } = await stranded();
    const file = screenshot();
    const before = written();
    const attempts: [string, Record<string, unknown>][] = [
      ["task_list", {}],
      ["task_list", { project: "all" }],
      ["task_list", { project: "beta" }],
      ["task_search", { query: "task" }],
      ["task_search", { query: "task", project: "alpha" }],
      ["task_read", { key: "ALP-1" }],
      ["task_read", { key: "ALP-9" }],
      ["task_update", { key: "ALP-1", status: "todo" }],
      ["task_delete", { key: "ALP-1" }],
      ["task_attach", { key: "ALP-1", path: file }],
      ["task_create", { title: "new" }],
      ["task_create", { title: "new", project: "alpha" }],
      ["task_update", { key: "BET-3", project: "current" }],
      ["task_update", { key: "BET-3", project: "alpha" }],
      ["task_create", { title: "child", project: "alpha", parent: "ALP-1" }],
      ["task_update", { key: "BET-3", parent: "BET-1" }],
    ];
    for (const [tool, input] of attempts) {
      expect([tool, input, await call(tool, input)]).toEqual([tool, input, { isError: true, text: answer }]);
    }
    expect(written()).toEqual(before);
    // `task_projects` reports the state, so the same answer is its result, not an error.
    expect(await call("task_projects")).toEqual({ isError: false, text: answer });
  });

  it("still works on the items it holds", async () => {
    const { call } = await stranded();
    const mine = await call("task_list", { mine: true });
    expect(mine.text).toMatch(/^1 item: assigned to you, task\/epic, the items you hold, /);
    expect(mine.text).toContain("BET-3");
    expect((await call("task_read", { key: "BET-3" })).text).toMatch(/^BET-3: beta held/);
    expect((await call("task_update", { key: "BET-3", status: "review" })).isError).toBe(false);
    expect((await call("task_attach", { key: "BET-3", path: screenshot() })).isError).toBe(false);
    expect((await call("task_update", { key: "BET-3", assign: "none" })).isError).toBe(false);
    expect((await call("task_read", { key: "BET-3" })).text).toBe(answer);
  });

  it("works on every project once it has the grant, and must name the project of a new item", async () => {
    const { store, call } = await stranded();
    await store.setAccess("a1", { all: true });
    // `current` is every project for a session that has none.
    const listed = await call("task_list");
    expect(listed.text).toMatch(/^5 items: task\/epic, all projects, /);
    expect((await call("task_search", { query: "beta" })).text).toMatch(/^4 items: "beta" in all projects/);
    expect((await call("task_read", { key: "ALP-1" })).isError).toBe(false);

    const unnamed = { isError: true, text: `${reason} Name a project instead of "current"; task_projects lists them.` };
    expect(await call("task_create", { title: "new" })).toEqual(unnamed);
    expect(await call("task_update", { key: "BET-3", project: "current" })).toEqual(unnamed);
    expect((await call("task_create", { title: "new", project: "beta" })).text).toMatch(/^Created:\nBET-5: new/);
    expect((await call("task_update", { key: "BET-3", project: "alpha" })).text).toMatch(/^Updated:\nALP-3: beta held/);

    const projects = (await call("task_projects")).text.split("\n");
    expect(projects.at(-1)).toBe(reason);
    expect(projects.slice(0, 2)).toEqual([
      "alpha (ALP): 2 open tasks, 1 open note; folders: /work/alpha",
      "beta (BET): 3 open tasks, 1 open note; folders: /work/beta",
    ]);
  });
});

describe("a session with the grant", () => {
  async function granted() {
    const projects = await board();
    await projects.store.setAccess("a1", { all: true });
    return { ...projects, call: sessionTools(projects.store) };
  }

  it("lists its own project as current, and every project or another one when asked", async () => {
    const { call } = await granted();
    expect((await call("task_list")).text).toMatch(/^1 item: task\/epic, project alpha, /);
    const all = await call("task_list", { project: "all" });
    expect(all.text).toMatch(/^5 items: task\/epic, all projects, /);
    expect((await call("task_list", { project: "BET" })).text).toMatch(/^4 items: task\/epic, project beta, /);
    expect((await call("task_list", { project: "all", kind: "note" })).text).toMatch(/^2 items: note, all projects/);
  });

  it("searches every project", async () => {
    const { call } = await granted();
    const found = await call("task_search", { query: "beta" });
    expect(found.text).toMatch(/^4 items: "beta" in all projects/);
    expect((await call("task_search", { query: "beta", project: "all" })).text).toMatch(/^4 items: /);
    expect((await call("task_search", { query: "beta", project: "current" })).text).toMatch(/^Nothing: "beta" in project alpha/);
  });

  it("reads, updates, attaches to and deletes every item", async () => {
    const { call } = await granted();
    expect((await call("task_read", { key: "BET-2" })).text).toMatch(/^BET-2: beta task/);
    expect((await call("task_read", { key: "ALP-2" })).text).toMatch(/^BET-4: moved away/);
    expect((await call("task_update", { key: "BET-2", assign: "me", status: "in_progress" })).text).toContain("assigned to: you");
    expect((await call("task_attach", { key: "BET-n1", path: screenshot() })).isError).toBe(false);
    expect((await call("task_delete", { key: "BET-4" })).text).toMatch(/^Deleted BET-4/);
  });

  it("creates in any project and moves any item into any project", async () => {
    const { call } = await granted();
    expect((await call("task_create", { title: "new" })).text).toMatch(/^Created:\nALP-3: new/);
    expect((await call("task_create", { title: "new", project: "beta" })).text).toMatch(/^Created:\nBET-5: new/);
    expect((await call("task_update", { key: "BET-2", project: "inbox" })).text).toMatch(/^Updated:\nT-1: beta task/);
    expect((await call("task_update", { key: "ALP-1", project: "beta" })).text).toMatch(/^Updated:\nBET-6: alpha task/);
  });

  it("names any item as parent and produced, and sees every relation in full", async () => {
    const { call } = await granted();
    expect((await call("task_create", { title: "child", project: "beta", parent: "BET-1" })).text).toContain(
      "epic: BET-1 [backlog] beta epic",
    );
    const note = await call("task_update", { key: "ALP-n1", produced: ["BET-1"], status: "processed" });
    expect(note.text).toContain("- BET-1 [backlog] beta epic");
    expect(note.text).toContain("- BET-2 [backlog] beta task");
  });

  it("is listed every project by task_projects, with its own marked", async () => {
    const { call } = await granted();
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): 1 open task, 1 open note; folders: /work/alpha ← your project",
      "beta (BET): 3 open tasks, 1 open note; folders: /work/beta",
      "gamma (GAM): 0 open tasks, 0 open notes; folders: /work/gamma",
      "inbox (T): 0 open tasks, 0 open notes; no linked folder",
    ]);
  });

  it("still cannot reach an archived project, like a session without the grant", async () => {
    const { store, gamma } = await granted();
    await store.create({ title: "gamma task", projectId: gamma }, USER);
    await store.archiveProject(gamma, USER);
    for (const call of [sessionTools(store), sessionTools(store, { agentId: "a3" })]) {
      expect(await call("task_read", { key: "GAM-1" })).toEqual({
        isError: true,
        text: "GAM-1 is in the archived project gamma; the user can restore the project in the Paseo app.",
      });
      expect(await call("task_list", { project: "gamma" })).toEqual({
        isError: true,
        text: "The project gamma is archived; the user can restore it in the Paseo app.",
      });
    }
    const all = await sessionTools(store)("task_list", { project: "all" });
    expect(all.text).not.toMatch(/gamma|GAM/);
    expect((await sessionTools(store)("task_projects")).text).not.toMatch(/gamma|GAM/);
  });
});

describe("the grant", () => {
  it("takes effect on the next call, and so does taking it back", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(true);
    await store.setAccess("a1", { all: true });
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(false);
    await store.setAccess("a1", OWN_ONLY);
    expect(await call("task_read", { key: "BET-2" })).toEqual({ isError: true, text: outside("BET-2") });
    // The item it holds stays in reach.
    expect((await call("task_read", { key: "BET-3" })).isError).toBe(false);
  });

  it("is one session's: another session in the same folder does not have it", async () => {
    const { store } = await board();
    await store.setAccess("a1", { all: true });
    const other = sessionTools(store, { agentId: "a3" });
    expect((await other("task_read", { key: "BET-2" })).isError).toBe(true);
    expect((await other("task_list", { project: "all" })).isError).toBe(true);
  });

  it("reaches a handoff successor on its first call, before the session hook has run", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const successor = sessionTools(store, { agentId: "new", metadata: { "paseo-continuity.predecessor": "old" } });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
    // Settled for the successor, which keeps it when the predecessor loses it.
    await store.setAccess("old", OWN_ONLY);
    expect((await store.access("new")).access).toEqual({ all: true });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
  });

  it("reaches a successor created after its predecessor was archived", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    await store.release("old");
    const successor = sessionTools(store, { agentId: "new", metadata: { "paseo-continuity.predecessor": "old" } });
    expect((await successor("task_list", { project: "all" })).isError).toBe(false);
  });

  it("stays off for a successor that took it back, whatever its predecessor has", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const successor = sessionTools(store, { agentId: "new", metadata: { "paseo-continuity.predecessor": "old" } });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
    await store.setAccess("new", OWN_ONLY);
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(true);
  });

  it("does not reach a session without that predecessor, such as one the granted session created", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const sessions: [string, Record<string, string>][] = [
      ["created", {}],
      ["continues-another", { "paseo-continuity.predecessor": "someone-else" }],
      ["names-it-otherwise", { parent: "old" }],
    ];
    for (const [agentId, metadata] of sessions) {
      const created = sessionTools(store, { agentId, metadata });
      expect([agentId, (await created("task_read", { key: "BET-2" })).isError]).toEqual([agentId, true]);
    }
  });
});
