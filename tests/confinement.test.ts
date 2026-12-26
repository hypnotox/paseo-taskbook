import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PREDECESSOR_KEY } from "paseo-plugin-core/contracts/continuity";
import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { OWN_ONLY, type TaskProjectId } from "../shared/projects.ts";
import { SYSTEM, USER } from "../shared/tasks.ts";
import { fakePaseo, link, paseoId, session, sessionTools, tempStores } from "./helpers.ts";

/*
 * The confinement table of `docs/topics/agents.md`, row by row: a session in its own project only,
 * with added projects, without a project for each cause, and with `/pboard all`; then what it may
 * hold, what it may hand to another session, and the backstop. The calling session is `a1` in
 * `/work/alpha` unless a test says otherwise.
 */

const temp = tempStores();

/** What the access of a session in alpha with its own project only covers, as refusals name it. */
const OWN_REACH = "this session's project alpha (ALP) only";
/** What a session is told about an item outside its access: by default, a session in alpha about an item of beta. */
const outside = (key: string, project = "beta (BET)", reach = OWN_REACH, command = "/pboard BET") =>
  `${key} is in the project ${project}, outside this session's access, which covers ${reach}. ` +
  `The user can hand it to this session by typing /ptask ${key}, or widen this session to its project by typing ${command}; you cannot run either command.`;
/** What a session in alpha is told about a project argument that names a project outside its access. */
const otherProject = (named: string, command: string, reach = OWN_REACH) =>
  `This session's access covers ${reach}, not ${named}. The user can widen this session to it by typing ${command}; you cannot run that command.`;
const STRANDED =
  "Without a project of its own or added projects, this session can reach and hold no item. " +
  "The user can widen it to a project by typing /pboard KEY, or to every project by typing /pboard all, or hand it an item by typing /ptask KEY; you cannot run these commands.";
const RELEASED = (keys: string) =>
  keys.includes(",")
    ? `\n\nReleased from this session because their projects are outside its access now: ${keys}. Stop working on them unless the user hands them back.`
    : `\n\nReleased from this session because its project is outside its access now: ${keys}. Stop working on it unless the user hands it back.`;

/**
 * The board every test starts from, written as the user:
 * - alpha: task `ALP-1`, note `ALP-n1` that produced `ALP-1` and `BET-2`;
 * - beta: epic `BET-1` with the tasks `BET-2` and `BET-3`, note `BET-n1`, and `BET-4`, which was
 *   `ALP-2` before it moved;
 * - gamma: task `GAM-1`.
 * Nobody holds anything.
 */
async function board() {
  const projects = await temp.board();
  const { store, alpha, beta, gamma } = projects;
  const alphaTask = await store.create({ title: "alpha task", projectId: alpha }, USER);
  const moved = await store.create({ title: "moved away", projectId: alpha }, USER);
  const alphaNote = await store.create({ title: "alpha note", kind: "note", projectId: alpha }, USER);
  const epic = await store.create({ title: "beta epic", kind: "epic", projectId: beta }, USER);
  const betaTask = await store.create({ title: "beta task", projectId: beta, parentId: epic.id }, USER);
  await store.create({ title: "beta held", projectId: beta, parentId: epic.id }, USER);
  await store.create({ title: "beta note", kind: "note", projectId: beta }, USER);
  await store.create({ title: "gamma task", projectId: gamma }, USER);
  await store.update(moved.id, { projectId: beta }, USER);
  await store.update(alphaNote.id, { produced: [alphaTask.id, betaTask.id] }, USER);
  return projects;
}

/** Assigns the item to the session as the user does in the app, which is not confined. */
async function hand(store: TaskStore, key: string, agentId = "a1") {
  const task = await store.resolve(key);
  return store.assign(task?.id ?? 0, session(agentId), false, USER);
}

/** Gives the session its own project plus these, as `/pboard KEY…` does. */
const add = (store: TaskStore, agentId: string, ...added: TaskProjectId[]) => store.setAccess(agentId, { all: false, added });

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
    arrange: async (store: TaskStore, gamma: TaskProjectId) => {
      await link(store, gamma, "prj_gone");
      return "/work/gamma";
    },
    reason: "This session's folder has no project board. The user can create one in the Paseo app.",
  },
  {
    cause: "its folder's project is archived",
    arrange: async (store: TaskStore, gamma: TaskProjectId) => {
      await store.archiveProject(gamma, USER);
      return "/work/gamma";
    },
    reason: "This session's folder is linked to the archived project gamma. The user can restore it in the Paseo app.",
  },
] as const;

describe("a shared meta board", () => {
  it("does not grant access through a creation preference or silently fall back to another board", async () => {
    const { store, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await store.setDefaultBoard(paseoId("prj_a"), inbox);
    await store.setAccess("a1", OWN_ONLY);
    const call = sessionTools(store);
    const refused = await call("task_create", { title: "Accidental" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("task_projects");
    expect(await store.list()).toEqual([]);
    expect((await call("task_projects")).text).toContain("No accessible creation default");
    expect((await call("task_create", { title: "Local", project: "current" })).text).toContain("ALP-1");
    await store.setAccess("a1", "default");
    expect((await call("task_create", { title: "Shared" })).text).toContain("T-1");
  });

  it("counts sibling tasks, but withholds details and prevents detaching them via an epic", async () => {
    const { store, inbox, alpha, beta } = await temp.board();
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    const epic = await store.create({ title: "Shared", projectId: inbox, kind: "epic" }, USER);
    const local = await store.create({ title: "Local", projectId: alpha, parentId: epic.id }, USER);
    const sibling = await store.create({ title: "Private", projectId: beta, status: "done", parentId: epic.id }, USER);
    const call = sessionTools(store);
    const read = await call("task_read", { key: epic.key });
    expect(read.text).toContain("progress: 1/2 done");
    expect(read.text).toContain("ALP-1 [backlog] Local");
    expect(read.text).not.toMatch(/Private|\[done\]/);
    expect((await call("task_read", { key: sibling.key })).isError).toBe(true);
    expect((await call("task_search", { query: "Private" })).text).toMatch(/^Nothing/);
    const before = written();
    for (const result of [await call("task_update", { key: epic.key, project: "ALP" }), await call("task_delete", { key: epic.key })]) {
      expect(result.isError).toBe(true);
      expect(result.text).toContain("outside this session's access");
      expect(result.text).not.toMatch(/Private|BET-1/);
    }
    expect(written()).toEqual(before);
    expect((await store.get(local.id))?.parentId).toBe(epic.id);
    expect((await store.get(sibling.id))?.parentId).toBe(epic.id);
    await store.setAccess("a1", { all: true });
    await store.archiveProject(beta, USER);
    expect((await call("task_delete", { key: epic.key })).isError).toBe(true);
    await store.restoreProject(beta);
    expect((await call("task_delete", { key: epic.key })).isError).toBe(false);
    expect((await store.get(sibling.id))?.parentId).toBeNull();
  });
});

describe("a session in its own project only", () => {
  it("lists its project, and all is its project too; other projects are refused with the command that adds them", async () => {
    const call = sessionTools((await board()).store);
    const own = await call("task_list");
    expect(own.text).toMatch(/^1 item: task\/epic, project alpha, /);
    expect(own.text).toContain("ALP-1");
    expect((await call("task_list", { project: "ALP" })).text).toMatch(/^1 item: /);
    expect((await call("task_list", { project: "all" })).text).toMatch(/^1 item: task\/epic, project alpha, /);
    expect(await call("task_list", { project: "beta" })).toEqual({ isError: true, text: otherProject("beta (BET)", "/pboard BET") });
    expect(await call("task_list", { project: "inbox" })).toEqual({ isError: true, text: otherProject("inbox (T)", "/pboard T") });
  });

  it("searches its project and nothing else", async () => {
    const call = sessionTools((await board()).store);
    const found = await call("task_search", { query: "task" });
    expect(found.text).toMatch(/^1 item: "task" in project alpha\n/);
    expect(found.text).toContain("ALP-1");
    expect((await call("task_search", { query: "beta" })).text).toMatch(/^Nothing: "beta" in project alpha/);
    expect((await call("task_search", { query: "beta", project: "all" })).text).toMatch(/^Nothing/);
    expect(await call("task_search", { query: "beta", project: "beta" })).toEqual({
      isError: true,
      text: otherProject("beta (BET)", "/pboard BET"),
    });
  });

  it("reads, updates, takes, deletes and attaches to its project's items only, and changes nothing for the others", async () => {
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
    expect((await call("task_update", { key: "ALP-1", status: "todo", assign: "me" })).isError).toBe(false);
    expect((await call("task_list", { mine: true })).text).toMatch(/^1 item: assigned to you, task\/epic, project alpha, /);
    expect((await call("task_attach", { key: "ALP-1", path: file })).isError).toBe(false);
    expect((await call("task_delete", { key: "ALP-1" })).text).toMatch(/^Deleted ALP-1/);
  });

  it("creates in its own project only", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    expect((await call("task_create", { title: "new" })).text).toMatch(/^Created:\nALP-3: new/);
    expect((await call("task_create", { title: "new", project: "alpha" })).text).toMatch(/^Created:\nALP-4: new/);
    const before = written();
    expect(await call("task_create", { title: "new", project: "beta" })).toEqual({
      isError: true,
      text: otherProject("beta (BET)", "/pboard BET"),
    });
    expect(written()).toEqual(before);
  });

  it("moves nothing out of its project, and nothing in from another", async () => {
    const { store } = await board();
    const call = sessionTools(store);
    const before = written();
    expect(await call("task_update", { key: "ALP-1", project: "beta" })).toEqual({
      isError: true,
      text: otherProject("beta (BET)", "/pboard BET"),
    });
    expect(await call("task_update", { key: "BET-2", project: "current" })).toEqual({ isError: true, text: outside("BET-2") });
    expect(written()).toEqual(before);
  });

  it("takes only its project's items as parent and produced", async () => {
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
  });

  it("is shown its own project only by task_projects, and told how the others open", async () => {
    const call = sessionTools((await board()).store);
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha ← your project · creation default",
      "Other projects are not listed: this session works on these only. The user can widen this session to another project by typing /pboard KEY with that project's key, or to every project by typing /pboard all; you cannot run either command.",
    ]);
  });

  it("can name only its own project, which the unknown-project error says", async () => {
    const call = sessionTools((await board()).store);
    expect(await call("task_list", { project: "nowhere" })).toEqual({
      isError: true,
      text:
        'No project "nowhere" that this session can name: its access covers this session\'s project alpha (ALP) only. ' +
        "The user can widen this session to another project by typing /pboard KEY with that project's key, or to every project by typing /pboard all; you cannot run either command.",
    });
  });

  it("is told that an item named by a former key moved, and where it is now", async () => {
    const call = sessionTools((await board()).store);
    expect(await call("task_read", { key: "ALP-2" })).toEqual({
      isError: true,
      text:
        "ALP-2 was moved and is now BET-4 in the project beta (BET), outside this session's access, which covers this session's project alpha (ALP) only. " +
        "The user can hand it to this session by typing /ptask BET-4, or widen this session to its project by typing /pboard BET; you cannot run either command.",
    });
  });

  it("sees a relation outside its access by key only", async () => {
    const { store } = await board();
    const note = (await sessionTools(store)("task_read", { key: "ALP-n1" })).text;
    expect(note).toContain("- ALP-1 [backlog] alpha task");
    expect(note.split("\n")).toContain("- BET-2");
    expect(note).not.toContain("beta task");
  });
});

describe("a session with added projects", () => {
  async function added() {
    const projects = await board();
    await add(projects.store, "a1", projects.beta);
    return { ...projects, call: sessionTools(projects.store) };
  }

  it("lists, searches, reads and changes the items of its own and the added projects, and all covers both", async () => {
    const { call } = await added();
    expect((await call("task_list")).text).toMatch(/^1 item: task\/epic, project alpha, /);
    expect((await call("task_list", { project: "BET" })).text).toMatch(/^4 items: task\/epic, project beta, /);
    expect((await call("task_list", { project: "all" })).text).toMatch(/^5 items: task\/epic, projects alpha, beta, /);
    expect((await call("task_search", { query: "task" })).text).toMatch(/^2 items: "task" in projects alpha, beta\n/);
    expect((await call("task_read", { key: "BET-2" })).text).toMatch(/^BET-2: beta task/);
    expect((await call("task_update", { key: "BET-2", assign: "me", status: "in_progress" })).text).toContain("assigned to: you");
    expect((await call("task_create", { title: "new", project: "beta", parent: "BET-1" })).text).toMatch(/^Created:\nBET-5: new/);
    expect((await call("task_update", { key: "ALP-1", project: "beta" })).text).toMatch(/^Updated:\nBET-6: alpha task/);
    expect((await call("task_update", { key: "BET-6", project: "current" })).text).toMatch(/^Updated:\nALP-3: alpha task/);
  });

  it("refuses another project with the command that keeps the added ones", async () => {
    const { call } = await added();
    const reach = "this session's project alpha (ALP) and the project its access adds, beta (BET)";
    expect(await call("task_read", { key: "GAM-1" })).toEqual({
      isError: true,
      text: outside("GAM-1", "gamma (GAM)", reach, "/pboard BET GAM"),
    });
    expect(await call("task_list", { project: "gamma" })).toEqual({
      isError: true,
      text: otherProject("gamma (GAM)", "/pboard BET GAM", reach),
    });
  });

  it("is shown its own and the added projects by task_projects", async () => {
    const { call } = await added();
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha ← your project · creation default",
      "beta (BET): project board, 3 open tasks, 1 open note; folders: /work/beta",
      "Other projects are not listed: this session works on these only. The user can widen this session to another project by typing /pboard BET KEY with that project's key, or to every project by typing /pboard all; you cannot run either command.",
    ]);
  });

  it("keeps an archived added project, which covers nothing until it is restored and still shows in refusals", async () => {
    const { store, beta, gamma } = await board();
    await add(store, "a1", gamma, beta);
    await store.archiveProject(gamma, USER);
    const call = sessionTools(store);
    expect((await call("task_list", { project: "all" })).text).toMatch(/^5 items: task\/epic, projects alpha, beta, /);
    // Listed, since the commands the tools print keep its key.
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha ← your project · creation default",
      "beta (BET): project board, 3 open tasks, 1 open note; folders: /work/beta",
      "gamma (GAM): in this session's access, archived, out of reach until the user restores it",
      "Other projects are not listed: this session works on these only. The user can widen this session to another project by typing /pboard GAM BET KEY with that project's key, or to every project by typing /pboard all; you cannot run either command.",
    ]);
    expect(await call("task_read", { key: "GAM-1" })).toEqual({
      isError: true,
      text: "GAM-1 is in the archived project gamma; the user can restore the project in the Paseo app.",
    });
    expect(await call("task_list", { project: "inbox" })).toEqual({
      isError: true,
      text: otherProject(
        "inbox (T)",
        "/pboard GAM BET T",
        "this session's project alpha (ALP) and the projects its access adds, gamma (GAM, archived, so out of reach until restored) and beta (BET)",
      ),
    });
    await store.restoreProject(gamma);
    expect((await call("task_read", { key: "GAM-1" })).text).toMatch(/^GAM-1: gamma task/);
  });
});

describe("an item a session holds outside its access", () => {
  /** `a1` holds BET-3 and ALP-1, in a workspace whose lookup fails, so its project is the guess from its cwd. */
  async function heldOutside() {
    const projects = await board();
    await hand(projects.store, "BET-3");
    await hand(projects.store, "ALP-1");
    const paseo = fakePaseo({}, {}, ["w1"]);
    return { ...projects, call: sessionTools(projects.store, { workspaceId: "w1", paseo }) };
  }

  it("is out of reach all the same: not read, listed, changed, moved or taken", async () => {
    const { store, call } = await heldOutside();
    const file = screenshot();
    const before = written();
    for (const [tool, input] of [
      ["task_read", { key: "BET-3" }],
      ["task_update", { key: "BET-3", status: "review" }],
      ["task_update", { key: "BET-3", project: "current" }],
      ["task_update", { key: "BET-3", assign: "me" }],
      ["task_delete", { key: "BET-3" }],
      ["task_attach", { key: "BET-3", path: file }],
    ] as const) {
      expect([tool, await call(tool, input)]).toEqual([tool, { isError: true, text: outside("BET-3") }]);
    }
    const mine = (await call("task_list", { mine: true })).text;
    expect(mine).toMatch(/^1 item: assigned to you, /);
    expect(mine).not.toContain("BET-3");
    expect((await call("task_search", { query: "beta" })).text).toMatch(/^Nothing/);
    expect((await call("task_read", { key: "BET-1" })).isError).toBe(true);
    // A failed workspace lookup leaves its project a guess, so the backstop released nothing.
    expect(written()).toEqual(before);
    expect((await store.resolve("BET-3"))?.assignee?.agentId).toBe("a1");
  });
});

describe("the backstop", () => {
  it("releases what a session holds outside its access at its next call, once its project is certain, and says so", async () => {
    const { store, beta } = await board();
    await hand(store, "ALP-1");
    await hand(store, "BET-3");
    await add(store, "a1", beta);
    const inAlpha = sessionTools(store, { workspaceId: "w1", paseo: fakePaseo({}, { w1: "prj_a" }) });
    expect((await inAlpha("task_list", { mine: true })).text).toMatch(/^2 items: assigned to you, /);

    // The workspace moved to the Paseo project gamma on Paseo's side: ALP-1 is outside the session's access now.
    const inGamma = sessionTools(store, { workspaceId: "w1", paseo: fakePaseo({}, { w1: "prj_c" }) });
    const answer = await inGamma("task_list", { mine: true });
    expect(answer.isError).toBe(false);
    expect(answer.text).toMatch(/^1 item: assigned to you, /);
    expect(answer.text).toContain("BET-3");
    expect(answer.text.endsWith(RELEASED("ALP-1"))).toBe(true);
    const released = await store.resolve("ALP-1");
    expect([released?.assignee, released?.releasedFrom]).toEqual([null, null]);
    expect((await store.history(released?.id ?? 0))[0]).toMatchObject({ type: "revoked", actor: SYSTEM });
    // Told once.
    expect((await inGamma("task_list", { mine: true })).text).not.toContain("Released");
  });

  it("adds the release to a refusal too", async () => {
    const { store } = await board();
    await hand(store, "BET-3");
    const call = sessionTools(store);
    expect(await call("task_read", { key: "BET-3" })).toEqual({ isError: true, text: outside("BET-3") + RELEASED("BET-3") });
    expect((await store.resolve("BET-3"))?.assignee).toBeNull();
  });

  it("releases nothing while the session's workspace cannot be looked up and its cwd stands in", async () => {
    const { store } = await board();
    await hand(store, "ALP-1");
    const call = sessionTools(store, { cwd: "/work/beta", workspaceId: "w1", paseo: fakePaseo({}, { w1: "prj_a" }, ["w1"]) });
    const before = written();
    const answer = await call("task_list");
    expect(answer.isError).toBe(false);
    expect(answer.text).not.toContain("Released");
    expect(written()).toEqual(before);
    expect((await store.resolve("ALP-1"))?.assignee?.agentId).toBe("a1");
  });
});

describe("handing an item to another session", () => {
  /** `a1` reaches every project; `a2`, "other session", works in `/work/alpha` with its own project only. */
  async function handing(sessions: Parameters<typeof fakePaseo>[0] = { a2: "other session" }, failing: string[] = []) {
    const projects = await board();
    await projects.store.setAccess("a1", { all: true });
    return { ...projects, call: sessionTools(projects.store, { paseo: fakePaseo(sessions, {}, failing) }) };
  }

  it("is refused when the receiving session cannot reach the item's project, and allowed once it can", async () => {
    const { store, beta, call } = await handing();
    const before = written();
    expect(await call("task_update", { key: "BET-2", assign: "a2" })).toEqual({
      isError: true,
      text: "BET-2 cannot go to other session (a2): that session cannot reach the project beta (BET). The user can widen that session to it by typing /pboard BET in it, or hand it over by typing /ptask BET-2 in that session; you cannot run either command.",
    });
    expect(written()).toEqual(before);
    expect((await call("task_update", { key: "ALP-1", assign: "a2" })).text).toContain("assigned to: other session (a2)");
    await add(store, "a2", beta);
    expect((await call("task_update", { key: "BET-2", assign: "a2" })).text).toContain("assigned to: other session (a2)");
  });

  it("is refused for a session Paseo does not know, and names the failure when Paseo cannot say where it is", async () => {
    const { call } = await handing({ a2: { title: "other session", cwd: "/work/alpha", workspaceId: "w2" } }, ["w2"]);
    const before = written();
    expect(await call("task_update", { key: "ALP-1", assign: "ghost" })).toEqual({ isError: true, text: "No Paseo session ghost." });
    expect(await call("task_update", { key: "ALP-1", assign: "a2" })).toEqual({
      isError: true,
      text: "Could not find where the session a2 is: workspace w2 lookup failed",
    });
    expect(written()).toEqual(before);
  });

  it("checks the project the item ends up in, when the same call moves it", async () => {
    const { store, call } = await handing();
    const before = written();
    const refused = await call("task_update", { key: "ALP-1", assign: "a2", project: "beta" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^ALP-1 cannot go to other session \(a2\): that session cannot reach the project beta \(BET\)\./);
    // /ptask would hand it over where it is now, not where the call moves it.
    expect(refused.text).not.toContain("/ptask");
    expect(written()).toEqual(before);
    const moved = await call("task_update", { key: "BET-2", assign: "a2", project: "alpha" });
    expect(moved.text).toMatch(/^Updated:\nALP-3: beta task\n/);
    expect(moved.text).toContain("assigned to: other session (a2)");
    expect((await store.resolve("ALP-3"))?.assignee?.agentId).toBe("a2");
  });
});

describe("moving an item another session holds", () => {
  async function heldByOther(sessions: Parameters<typeof fakePaseo>[0] = { a2: "other session" }) {
    const projects = await board();
    await projects.store.setAccess("a1", { all: true });
    await hand(projects.store, "ALP-1", "a2");
    return { ...projects, call: sessionTools(projects.store, { paseo: fakePaseo(sessions) }) };
  }

  it("is refused out of the holder's access, naming the holder, and allowed within it", async () => {
    const { store, beta, call } = await heldByOther();
    const before = written();
    expect(await call("task_update", { key: "ALP-1", project: "beta" })).toEqual({
      isError: true,
      text: "ALP-1 is held by other session (a2), which cannot reach the project beta (BET), so it stays where it is. The user can widen that session to it by typing /pboard BET in it; you cannot run that command.",
    });
    expect(written()).toEqual(before);
    await add(store, "a2", beta);
    expect((await call("task_update", { key: "ALP-1", project: "beta" })).text).toMatch(/^Updated:\nBET-5: alpha task/);
  });

  it("is allowed when the same call releases it, and refused for a holder Paseo no longer knows", async () => {
    const { store, call } = await heldByOther();
    expect((await call("task_update", { key: "ALP-1", project: "beta", assign: "none" })).text).toContain("assigned to: nobody");
    await hand(store, "ALP-n1", "ghost");
    expect(await call("task_update", { key: "ALP-n1", project: "beta" })).toEqual({
      isError: true,
      text: "ALP-n1 is held by session ghost (ghost), which Paseo no longer knows, so it stays where it is.",
    });
  });
});

describe.each(CAUSES)("a session without a project because $cause", ({ arrange, reason }) => {
  const answer = `${reason} ${STRANDED}`;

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
      ["task_list", { mine: true }],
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

  it("holds nothing: what it held is released at its next call", async () => {
    const { store, call } = await stranded();
    await hand(store, "BET-3");
    expect(await call("task_read", { key: "BET-3" })).toEqual({ isError: true, text: answer + RELEASED("BET-3") });
    expect((await store.resolve("BET-3"))?.assignee).toBeNull();
  });

  it("works on the added projects, and must name the project of a new item", async () => {
    const { store, beta, call } = await stranded();
    await add(store, "a1", beta);
    expect((await call("task_list")).text).toMatch(/^4 items: task\/epic, project beta, /);
    expect((await call("task_read", { key: "ALP-1" })).text).toBe(
      outside("ALP-1", "alpha (ALP)", "only the added project beta (BET)", "/pboard BET ALP"),
    );
    const unnamed = {
      isError: true,
      text: `${reason} No accessible creation default. Pass a board key as project. task_projects lists them.`,
    };
    expect(await call("task_create", { title: "new" })).toEqual(unnamed);
    expect((await call("task_create", { title: "new", project: "beta" })).text).toMatch(/^Created:\nBET-5: new/);
    expect((await call("task_projects")).text.split("\n")).toEqual([
      "beta (BET): project board, 4 open tasks, 1 open note; folders: /work/beta",
      "Other projects are not listed: this session works on these only. The user can widen this session to another project by typing /pboard BET KEY with that project's key, or to every project by typing /pboard all; you cannot run either command.",
      "No accessible creation default. Pass a board key as project to task_create.",
      reason,
    ]);
  });

  it("works on every project with all, and must name the project of a new item", async () => {
    const { store, call } = await stranded();
    await store.setAccess("a1", { all: true });
    // `current` is every project for a session that has none.
    const listed = await call("task_list");
    // Gamma's task is left out where the cause is that gamma is archived.
    expect(listed.text).toMatch(/^(5|6) items: task\/epic, all projects, /);
    expect((await call("task_search", { query: "beta" })).text).toMatch(/^4 items: "beta" in all projects/);
    expect((await call("task_read", { key: "ALP-1" })).isError).toBe(false);

    const unnamed = {
      isError: true,
      text: `${reason} No accessible creation default. Pass a board key as project. task_projects lists them.`,
    };
    expect(await call("task_create", { title: "new" })).toEqual(unnamed);
    expect(await call("task_update", { key: "BET-3", project: "current" })).toEqual({
      isError: true,
      text: `${reason} Name a project instead of "current"; task_projects lists them.`,
    });
    expect((await call("task_create", { title: "new", project: "beta" })).text).toMatch(/^Created:\nBET-5: new/);
    expect((await call("task_update", { key: "BET-3", project: "alpha" })).text).toMatch(/^Updated:\nALP-3: beta held/);

    const projects = (await call("task_projects")).text.split("\n");
    expect(projects.at(-1)).toBe(reason);
    expect(projects.slice(0, 2)).toEqual([
      "alpha (ALP): project board, 2 open tasks, 1 open note; folders: /work/alpha",
      "beta (BET): project board, 3 open tasks, 1 open note; folders: /work/beta",
    ]);
  });
});

describe("a session with all", () => {
  async function granted() {
    const projects = await board();
    await projects.store.setAccess("a1", { all: true });
    return { ...projects, call: sessionTools(projects.store) };
  }

  it("lists its own project as current, and every project or another one when asked", async () => {
    const { call } = await granted();
    expect((await call("task_list")).text).toMatch(/^1 item: task\/epic, project alpha, /);
    const all = await call("task_list", { project: "all" });
    expect(all.text).toMatch(/^6 items: task\/epic, all projects, /);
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
      "alpha (ALP): project board, 1 open task, 1 open note; folders: /work/alpha ← your project · creation default",
      "beta (BET): project board, 3 open tasks, 1 open note; folders: /work/beta",
      "gamma (GAM): project board, 1 open task, 0 open notes; folders: /work/gamma",
      "inbox (T): meta board, 0 open tasks, 0 open notes; no linked folder",
    ]);
  });

  it("still cannot reach an archived project, like a session with its own project only", async () => {
    const { store, gamma } = await granted();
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

describe("the access", () => {
  it("takes effect on the next call, and so does narrowing it", async () => {
    const { store, beta } = await board();
    const call = sessionTools(store);
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(true);
    await store.setAccess("a1", { all: true });
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(false);
    await add(store, "a1", beta);
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(false);
    expect((await call("task_read", { key: "GAM-1" })).isError).toBe(true);
    await store.setAccess("a1", OWN_ONLY);
    expect(await call("task_read", { key: "BET-2" })).toEqual({ isError: true, text: outside("BET-2") });
  });

  it("is one session's: another session in the same folder does not have it", async () => {
    const { store, beta } = await board();
    await store.setAccess("a1", { all: true });
    await add(store, "a2", beta);
    const other = sessionTools(store, { agentId: "a3" });
    expect((await other("task_read", { key: "BET-2" })).isError).toBe(true);
    expect((await other("task_list", { project: "beta" })).isError).toBe(true);
  });

  it("reaches a handoff successor on its first call, before the session hook has run", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const successor = sessionTools(store, { agentId: "new", metadata: { [PREDECESSOR_KEY]: "old" } });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
    // Settled for the successor, which keeps it when the predecessor loses it.
    await store.setAccess("old", OWN_ONLY);
    expect((await store.access("new")).access).toEqual({ all: true });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
  });

  it("reaches a successor created after its predecessor was archived, with its added projects", async () => {
    const { store, beta } = await board();
    await add(store, "old", beta);
    await store.release("old");
    const successor = sessionTools(store, { agentId: "new", metadata: { [PREDECESSOR_KEY]: "old" } });
    expect((await successor("task_list", { project: "beta" })).isError).toBe(false);
    expect((await successor("task_list", { project: "gamma" })).isError).toBe(true);
  });

  it("stays narrow for a successor the user narrowed, whatever its predecessor has", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const successor = sessionTools(store, { agentId: "new", metadata: { [PREDECESSOR_KEY]: "old" } });
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(false);
    await store.setAccess("new", OWN_ONLY);
    expect((await successor("task_read", { key: "BET-2" })).isError).toBe(true);
  });

  it("does not reach a session without that predecessor, such as one the widened session created", async () => {
    const { store } = await board();
    await store.setAccess("old", { all: true });
    const sessions: [string, Record<string, string>][] = [
      ["created", {}],
      ["continues-another", { [PREDECESSOR_KEY]: "someone-else" }],
      ["names-it-otherwise", { parent: "old" }],
    ];
    for (const [agentId, metadata] of sessions) {
      const created = sessionTools(store, { agentId, metadata });
      expect([agentId, (await created("task_read", { key: "BET-2" })).isError]).toEqual([agentId, true]);
    }
  });
});

describe("project default access", () => {
  const noPlaces = { places: new Map(), actor: USER };

  it("grants unset sessions their project's configured default access (selected and all), directed and non-transitive", async () => {
    const { store, alpha, beta, gamma } = await board();
    // alpha -> beta and beta -> gamma: alpha reaches beta ONLY (directed & non-transitive).
    await store.setProjectDefaultAccess(alpha, { all: false, added: [beta] }, noPlaces);
    await store.setProjectDefaultAccess(beta, { all: false, added: [gamma] }, noPlaces);

    const inAlpha = sessionTools(store, { agentId: "a1", cwd: "/work/alpha" });
    const inBeta = sessionTools(store, { agentId: "a2", cwd: "/work/beta" });
    expect((await inAlpha("task_read", { key: "BET-2" })).isError).toBe(false);
    expect((await inAlpha("task_list", { project: "beta" })).isError).toBe(false);
    // Non-transitive: alpha cannot reach gamma via beta.
    expect((await inAlpha("task_read", { key: "GAM-1" })).isError).toBe(true);
    // Directed: beta cannot reach alpha just because alpha reaches beta.
    expect((await inBeta("task_read", { key: "ALP-1" })).isError).toBe(true);
    expect((await inBeta("task_read", { key: "GAM-1" })).isError).toBe(false);

    // Setting alpha's default to all immediately widens unset sessions in alpha to every active project.
    await store.setProjectDefaultAccess(alpha, { all: true }, noPlaces);
    expect((await inAlpha("task_read", { key: "GAM-1" })).isError).toBe(false);
    expect((await inAlpha("task_projects", {})).text).toContain("gamma (GAM)");
  });

  it("respects explicit /pboard own override and /pboard default reset, and omits archived default targets from refusals", async () => {
    const { store, alpha, beta } = await board();
    await store.setProjectDefaultAccess(alpha, { all: false, added: [beta] }, noPlaces);
    const call = sessionTools(store);

    // Explicit OWN_ONLY override suppresses alpha's default access to beta.
    await store.setAccess("a1", OWN_ONLY);
    expect(await call("task_read", { key: "BET-2" })).toEqual({ isError: true, text: outside("BET-2") });

    // Switching back to "default" restores alpha's default access to beta.
    await store.setAccess("a1", "default");
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(false);
    // Refusal for gamma includes active default target BET in the suggested /pboard command.
    expect((await call("task_read", { key: "GAM-1" })).text).toContain("/pboard BET GAM");

    // Archiving beta omits BET from effectiveAccess so refusals never suggest an archived key that /pboard would reject.
    await store.archiveProject(beta, USER);
    const refused = await call("task_read", { key: "GAM-1" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("/pboard GAM");
    expect(refused.text).not.toContain("/pboard BET GAM");
    expect((await call("task_projects", {})).text).not.toContain("beta (BET)");

    // Restoring beta immediately makes it reachable again for "default" sessions in alpha.
    await store.restoreProject(beta);
    expect((await call("task_read", { key: "BET-2" })).isError).toBe(false);
  });

  it("lets agents assign items to another session whose project default covers that item, and runs the backstop on folder changes", async () => {
    const { store, alpha, beta } = await board();
    await store.setProjectDefaultAccess(alpha, { all: false, added: [beta] }, noPlaces);
    const paseo = fakePaseo({ a1: { title: "first", cwd: "/work/alpha" }, a2: { title: "second", cwd: "/work/alpha" } });
    const call = sessionTools(store, { agentId: "a1", cwd: "/work/alpha", paseo });
    // a2 is in alpha with "default" access -> reaches beta via alpha's default, so a1 can assign BET-2 to a2.
    expect((await call("task_update", { key: "BET-2", assign: "a2" })).isError).toBe(false);
    expect((await store.resolve("BET-2"))?.assignee?.agentId).toBe("a2");

    // If a2 moves to gamma (whose default does not cover beta), its next tool call backstop revokes BET-2.
    const moved = sessionTools(store, {
      agentId: "a2",
      cwd: "/work/gamma",
      paseo: fakePaseo({ a2: { title: "second", cwd: "/work/gamma" } }),
    });
    const list = await moved("task_list", {});
    expect(list.text).toContain(RELEASED("BET-2"));
    expect((await store.resolve("BET-2"))?.assignee).toBeNull();
  });
});
