import type { AgentToolContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { holderPlace, holderPlaces } from "../server/projects.ts";
import { type HolderPlaces, NeedsHolderPlaces, type Snapshot, type TaskStore } from "../server/store.ts";
import { type HolderPlace, OWN_ONLY, type SessionAccess, type StoredSessionAccess, type TaskProjectId } from "../shared/projects.ts";
import { describeEvent, SYSTEM, type Task, USER } from "../shared/tasks.ts";
import { fakePaseo, paseoId, session, tempStores } from "./helpers.ts";

const temp = tempStores();

const added = (...ids: TaskProjectId[]): SessionAccess => ({ all: false, added: ids });
const inFolder = (paseoProjectId: string | null): HolderPlace => ({
  kind: "folder",
  paseoProjectId: paseoProjectId === null ? null : paseoId(paseoProjectId),
});
const GONE: HolderPlace = { kind: "gone" };
const places = (entries: Record<string, HolderPlace>): HolderPlaces => new Map(Object.entries(entries));
const keys = (items: readonly Task[]) => items.map((item) => item.key).sort();
/** The added projects, in any order. */
const addedSet = (access: StoredSessionAccess) => (access === "default" ? "default" : access.all ? "all" : [...access.added].sort());

/** A task in `projectId` held by `agentId`. */
async function heldItem(store: TaskStore, projectId: TaskProjectId, agentId: string, title = "held"): Promise<Task> {
  const task = await store.create({ title, projectId }, USER);
  return store.assign(task.id, session(agentId), false, USER);
}

describe("a session's access from /pboard", () => {
  it("is default and not set for a session nobody set, and set exactly to default, all, own, or own plus added projects", async () => {
    const { store, beta, gamma } = await temp.board();
    expect(await store.access("a1")).toEqual({ set: false, access: "default" });
    await store.setAccess("a1", { all: true });
    expect(await store.access("a1")).toEqual({ set: true, access: { all: true } });
    // Duplicates count once, in the order named.
    await store.setAccess("a1", added(gamma, beta, gamma));
    expect(await store.access("a1")).toEqual({ set: true, access: added(gamma, beta) });
    // A setting replaces the added projects; it never adds to them.
    await store.setAccess("a1", added(beta));
    expect(await store.access("a1")).toEqual({ set: true, access: added(beta) });
    await store.setAccess("a1", OWN_ONLY);
    expect(await store.access("a1")).toEqual({ set: true, access: OWN_ONLY });
    await store.setAccess("a1", "default");
    expect(await store.access("a1")).toEqual({ set: true, access: "default" });
    expect(await store.access("a2")).toEqual({ set: false, access: "default" });
  });

  it("keeps no added projects with default, all or own", async () => {
    const { store, beta } = await temp.board();
    const stored = () => temp.sqlite().prepare("SELECT count(*) AS n FROM session_added_projects WHERE agent_id = 'a1'").get()?.n;
    await store.setAccess("a1", added(beta));
    expect(stored()).toBe(1);
    await store.setAccess("a1", { all: true });
    expect(stored()).toBe(0);
    await store.setAccess("a1", added(beta));
    await store.setAccess("a1", OWN_ONLY);
    expect(stored()).toBe(0);
    await store.setAccess("a1", added(beta));
    await store.setAccess("a1", "default");
    expect(stored()).toBe(0);
  });

  it("writes nothing when nothing changes", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.setAccess("a1", added(alpha, beta));
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await store.setAccess("a1", added(beta, alpha));
    await store.setAccess("a2", OWN_ONLY);
    await store.setAccess("a2", OWN_ONLY);
    await store.setAccess("a3", "default");
    await store.setAccess("a3", "default");
    expect(pushed).toHaveLength(2);
  });

  it("refuses a project that does not exist, and an archived one it does not have already, changing nothing", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.setAccess("a1", added(alpha));
    await expect(store.setAccess("a1", added(alpha, "tp_nothing" as TaskProjectId))).rejects.toThrow(/does not exist/);
    await store.archiveProject(beta, USER);
    await expect(store.setAccess("a1", added(alpha, beta))).rejects.toThrow(/beta is archived/);
    expect((await store.access("a1")).access).toEqual(added(alpha));
    // One it has already stays, archived.
    await store.restoreProject(beta);
    await store.setAccess("a1", added(alpha, beta));
    await store.archiveProject(beta, USER);
    await store.setAccess("a1", added(beta));
    expect((await store.access("a1")).access).toEqual(added(beta));
  });

  it("survives reopening the store", async () => {
    const { store: first, beta } = await temp.board();
    await first.setAccess("a1", { all: true });
    await first.setAccess("a2", OWN_ONLY);
    await first.setAccess("a3", added(beta));
    await first.setAccess("a4", "default");
    first.close();
    const second = temp.open();
    expect(await second.access("a1")).toEqual({ set: true, access: { all: true } });
    expect(await second.access("a2")).toEqual({ set: true, access: OWN_ONLY });
    expect(await second.access("a4")).toEqual({ set: true, access: "default" });
    expect((await second.snapshot()).sessionAccess).toEqual({ a1: { all: true }, a2: OWN_ONLY, a3: added(beta) });
  });

  it("is pushed to the apps with the board for every overridden session, omitting default sessions", async () => {
    const { store, beta } = await temp.board();
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await store.setAccess("a2", { all: true });
    await store.setAccess("a1", added(beta));
    await store.setAccess("a2", OWN_ONLY);
    await store.setAccess("a2", "default");
    expect(pushed.map((snapshot) => snapshot.sessionAccess)).toEqual([
      { a2: { all: true } },
      { a1: added(beta), a2: { all: true } },
      { a1: added(beta), a2: OWN_ONLY },
      { a1: added(beta) },
    ]);
  });

  it("stays when the session is archived and when its project is", async () => {
    const { store, alpha } = await temp.board();
    await store.setAccess("a1", added(alpha));
    await store.release("a1");
    await store.archiveProject(alpha, USER);
    expect((await store.access("a1")).access).toEqual(added(alpha));
  });
});

describe("a handoff successor's access", () => {
  it("is its predecessor's, also when the predecessor never had one", async () => {
    const { store, beta } = await temp.board();
    await store.setAccess("old", { all: true });
    expect(await store.inheritAccess("old", "new")).toEqual({ all: true });
    expect(await store.access("new")).toEqual({ set: true, access: { all: true } });
    await store.setAccess("old2", added(beta));
    expect(await store.inheritAccess("old2", "new2")).toEqual(added(beta));
    expect(await store.inheritAccess("plain", "next")).toBe("default");
    expect(await store.access("next")).toEqual({ set: true, access: "default" });
    // The predecessor keeps its own.
    expect((await store.access("old")).access).toEqual({ all: true });
    expect((await store.access("plain")).set).toBe(false);
  });

  it("is settled once: what the predecessor gets or loses later does not reach it, and its own setting stays", async () => {
    const { store, beta } = await temp.board();
    await store.inheritAccess("old", "new");
    await store.setAccess("old", { all: true });
    expect(await store.inheritAccess("old", "new")).toBe("default");

    await store.setAccess("old2", { all: true });
    await store.inheritAccess("old2", "new2");
    await store.setAccess("new2", added(beta));
    expect(await store.inheritAccess("old2", "new2")).toEqual(added(beta));
    await store.setAccess("old2", OWN_ONLY);
    await store.setAccess("new", { all: true });
    expect(await store.inheritAccess("old", "new")).toEqual({ all: true });
  });

  it("records the session it came from, and none for one the user set", async () => {
    const store = temp.open();
    await store.setAccess("old", { all: true });
    await store.inheritAccess("old", "new");
    const rows = temp.sqlite().prepare("SELECT agent_id, mode, inherited_from FROM session_grants ORDER BY agent_id").all();
    expect(rows).toEqual([
      { agent_id: "new", mode: "all", inherited_from: "old" },
      { agent_id: "old", mode: "all", inherited_from: null },
    ]);
    // The user's own setting replaces where it came from, also when it sets what the session inherited.
    await store.setAccess("new", { all: true });
    expect(temp.sqlite().prepare("SELECT mode, inherited_from FROM session_grants WHERE agent_id = 'new'").get()).toEqual({
      mode: "all",
      inherited_from: null,
    });
  });

  it("joins the predecessor's added projects to the successor's own, and is set afterwards", async () => {
    const { store, beta, gamma } = await temp.board();
    await store.setAccess("old", added(beta));
    // As the upgrade leaves a session that held items: added projects without a set access.
    temp.sqlite().prepare("INSERT INTO session_added_projects (agent_id, board_id) VALUES ('new', ?)").run(gamma);
    expect(await store.access("new")).toEqual({ set: false, access: added(gamma) });
    expect(addedSet(await store.inheritAccess("old", "new"))).toEqual([beta, gamma].sort());
    expect((await store.access("new")).set).toBe(true);
  });

  /**
   * `old` holds a task in beta and an archived task in gamma, and was released from a task in
   * inbox when it was archived; its own access adds alpha.
   */
  async function predecessor(accessOf: (projects: Awaited<ReturnType<typeof temp.board>>) => SessionAccess | null) {
    const projects = await temp.board();
    const access = accessOf(projects);
    const { store, beta, gamma, inbox } = projects;
    const released = await heldItem(store, inbox, "old", "released from");
    await store.release("old");
    const held = await heldItem(store, beta, "old");
    const finished = await store.create({ title: "finished", projectId: gamma, status: "done" }, USER);
    await store.assign(finished.id, session("old"), false, USER);
    await store.archive(new Date("2099-01-01T00:00:00.000Z"), 1);
    if (access) await store.setAccess("old", access);
    return { ...projects, items: [released, held, finished] };
  }

  for (const order of ["items first", "access first"] as const) {
    it(`gains the projects of the items it takes over, archived ones too, and releases nothing (${order})`, async () => {
      const { store, alpha, beta, gamma, inbox, items } = await predecessor(({ alpha }) => added(alpha));
      const handOff = async () => {
        if (order === "items first") {
          await store.inherit("old", session("new"), null);
          await store.inheritAccess("old", "new");
        } else {
          await store.inheritAccess("old", "new");
          await store.inherit("old", session("new"), null);
        }
      };
      await handOff();
      expect(addedSet((await store.access("new")).access)).toEqual([alpha, beta, gamma, inbox].sort());
      for (const item of items) expect((await store.get(item.id))?.assignee?.agentId).toBe("new");
      const events = await Promise.all(items.map(async (item) => (await store.history(item.id))[0]?.type));
      expect(events).toEqual(["inherited", "inherited", "inherited"]);
      // The predecessor's own access is untouched.
      expect((await store.access("old")).access).toEqual(added(alpha));
    });

    it(`gains only the projects its own project does not cover, where its place gives one (${order})`, async () => {
      const { store, gamma, inbox } = await predecessor(() => null);
      // The successor starts in the predecessor's workspace, here beta's folder: the held BET item needs nothing added.
      if (order === "items first") await store.inherit("old", session("new"), inFolder("prj_b"));
      await store.inheritAccess("old", "new");
      if (order === "access first") await store.inherit("old", session("new"), inFolder("prj_b"));
      expect(addedSet((await store.access("new")).access)).toEqual([gamma, inbox].sort());
    });

    it(`keeps all without added projects when the predecessor had all (${order})`, async () => {
      const { store } = await predecessor(() => ({ all: true }));
      if (order === "items first") await store.inherit("old", session("new"), null);
      await store.inheritAccess("old", "new");
      if (order === "access first") await store.inherit("old", session("new"), null);
      expect(await store.access("new")).toEqual({ set: true, access: { all: true } });
      expect(temp.sqlite().prepare("SELECT count(*) AS n FROM session_added_projects WHERE agent_id = 'new'").get()?.n).toBe(0);
    });
  }
});

describe("releasing items outside their holder's access", () => {
  /**
   * `a1` works in the folder of alpha (`prj_a`) with beta and gamma added, and holds ALP-1, BET-1
   * and GAM-1, which is archived. `a2` works in beta's folder and holds BET-2.
   */
  async function holding() {
    const projects = await temp.board();
    const { store, alpha, beta, gamma } = projects;
    await store.setAccess("a1", added(beta, gamma));
    const own = await heldItem(store, alpha, "a1");
    const other = await heldItem(store, beta, "a1");
    const archived = await store.create({ title: "finished", projectId: gamma, status: "done" }, USER);
    await store.assign(archived.id, session("a1"), false, USER);
    await store.archive(new Date("2099-01-01T00:00:00.000Z"), 1);
    const elsewhere = await heldItem(store, beta, "a2");
    const where = places({ a1: inFolder("prj_a"), a2: inFolder("prj_b") });
    return { ...projects, own, other, archived, elsewhere, where };
  }

  it("releases what a narrowed access no longer covers, archived items too, as the user's revoked events", async () => {
    const { store, beta, own, other, archived, where } = await holding();
    const before = (await store.list()).find((candidate) => candidate.id === archived.id);
    const released = await store.setAccess("a1", added(beta), { places: where, actor: USER });
    expect(keys(released)).toEqual(["GAM-1"]);
    // As they were held, so the caller knows whom to tell.
    expect(released[0]?.assignee?.agentId).toBe("a1");

    const after = await store.list();
    const item = after.find((candidate) => candidate.id === archived.id);
    expect(item).toMatchObject({ assignee: null, releasedFrom: null, archivedAt: "2099-01-01T00:00:00.000Z" });
    expect(item?.updatedAt).toBe(before?.updatedAt);
    for (const kept of [own, other]) expect((await store.get(kept.id))?.assignee?.agentId).toBe("a1");

    const [event] = await store.history(archived.id);
    expect(event).toMatchObject({ type: "revoked", actor: USER, changes: { assignee: { old: session("a1"), new: null } } });
    expect(event?.changes.releasedFrom).toBeUndefined();
    expect(event && describeEvent(event, () => null)).toBe("released: outside its session's access");
    // Worded apart from a session's and a project's archive.
    expect(describeEvent({ ...(event as NonNullable<typeof event>), type: "released" }, () => null)).not.toBe(
      "released: outside its session's access",
    );
    // No successor takes it back.
    expect(await store.inherit("a1", session("next"), null)).toBe(2);
    expect((await store.list()).find((candidate) => candidate.id === archived.id)?.assignee).toBeNull();
  });

  it("previews exactly what the change releases, and the preview writes nothing", async () => {
    const { store, alpha, own, where } = await holding();
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    const historyBefore = await store.history(own.id);

    const preview = await store.setAccess("a1", OWN_ONLY, { places: where, actor: USER, dryRun: true });
    expect(keys(preview)).toEqual(["BET-1", "GAM-1"]);
    expect(pushed).toEqual([]);
    expect((await store.access("a1")).access).not.toEqual(OWN_ONLY);
    expect(keys((await store.list()).filter((item) => item.assignee?.agentId === "a1"))).toEqual(["ALP-1", "BET-1", "GAM-1"]);
    expect(await store.history(own.id)).toEqual(historyBefore);

    const done = await store.setAccess("a1", OWN_ONLY, { places: where, actor: USER });
    expect(keys(done)).toEqual(keys(preview));
    expect(pushed).toHaveLength(1);

    // The same for a change to links.
    const linkPreview = await store.linkProjectReleasing(alpha, paseoId("new"), { places: where, actor: USER, dryRun: true });
    expect(keys(linkPreview.released)).toEqual(["ALP-1"]);
    expect(linkPreview.result.links.map((link) => link.paseoProjectId)).toEqual(["new"]);
    expect((await store.get(own.id))?.assignee?.agentId).toBe("a1");
  });

  it("fails without changes when a holder's place is missing", async () => {
    const { store, beta, gamma } = await holding();
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await expect(store.setAccess("a1", added(beta), { places: places({ a2: inFolder("prj_b") }), actor: USER })).rejects.toThrow(
      /session a1/,
    );
    expect((await store.access("a1")).access).toEqual(added(beta, gamma));
    await expect(
      store.linkProjectReleasing(beta, paseoId("new"), { places: places({ a1: inFolder("prj_a") }), actor: USER }),
    ).rejects.toThrow(/session a2/);
    const saved = (await store.projects()).find((project) => project.id === beta);
    expect(saved?.links.map((link) => link.paseoProjectId)).toEqual(["prj_b"]);
    expect(pushed).toEqual([]);
    // A session that holds nothing needs no place.
    expect(await store.setAccess("a9", OWN_ONLY, { places: places({}), actor: USER })).toEqual([]);
  });

  it("releases every item of a holder Paseo no longer knows, and nothing of one with all elsewhere", async () => {
    const { store, alpha, own, elsewhere } = await holding();
    await store.setAccess("a2", { all: true });
    await store.setAccess("a1", OWN_ONLY);
    const { released } = await store.linkProjectReleasing(alpha, paseoId("prj_a"), {
      places: places({ a1: GONE, a2: inFolder(null) }),
      actor: USER,
    });
    expect(keys(released)).toEqual(["ALP-1", "BET-1", "GAM-1"]);
    expect((await store.get(own.id))?.assignee).toBeNull();
    expect((await store.get(elsewhere.id))?.assignee?.agentId).toBe("a2");
  });

  it("maps holders' folders through the links as the same change leaves them: unlink, relink, create with a folder", async () => {
    const { store, alpha, inbox } = await temp.board();
    const inAlpha = await heldItem(store, alpha, "a1");
    const inInbox = await heldItem(store, inbox, "a2");
    const where = places({ a1: inFolder("prj_a"), a2: inFolder("prj_a") });

    // Both sessions retain their project board and gain direct access to inbox.
    const relinked = await store.linkProjectReleasing(inbox, paseoId("prj_a"), { places: where, actor: USER });
    expect(keys(relinked.released)).toEqual([]);
    expect((await store.get(inAlpha.id))?.assignee?.agentId).toBe("a1");
    expect((await store.get(inInbox.id))?.assignee?.agentId).toBe("a2");

    const unlinked = await store.unlinkProjectReleasing(inbox, paseoId("prj_a"), { places: where, actor: USER });
    expect(unlinked.result.id).toBe(inbox);
    expect(keys(unlinked.released)).toEqual([inInbox.key]);

    const replaced = await store.linkProjectReleasing(alpha, paseoId("new"), { places: where, actor: USER });
    expect(keys(replaced.released)).toEqual([inAlpha.key]);
    const held = await heldItem(store, alpha, "a3");
    const created = await store.createProjectReleasing(
      { name: "fresh", paseoProjectId: paseoId("prj_a") },
      { places: places({ a3: inFolder("prj_a") }), actor: USER },
    );
    expect(created.result.links.map((link) => link.paseoProjectId)).toEqual(["prj_a"]);
    expect(keys(created.released)).toEqual([held.key]);
  });

  it("releases an item the user moves outside its holder's access, and keeps one moved within it", async () => {
    const { store, alpha, beta, inbox, own, other } = await holding();
    const where = places({ a1: inFolder("prj_a") });
    const moved = await store.updateReleasing(own.id, { projectId: inbox }, USER, { places: where, actor: USER });
    expect(moved.result).toMatchObject({ projectId: inbox, assignee: null, releasedFrom: null });
    // Released where the move put it.
    expect(keys(moved.released)).toEqual(["T-1"]);
    expect((await store.history(own.id)).map((event) => event.type).slice(0, 2)).toEqual(["revoked", "updated"]);

    const within = await store.updateReleasing(other.id, { projectId: alpha }, USER, { places: where, actor: USER });
    expect(within.released).toEqual([]);
    expect(within.result.assignee?.agentId).toBe("a1");
    // A move of an item nobody holds needs no place.
    expect((await store.updateReleasing(own.id, { projectId: beta }, USER, { places: places({}), actor: USER })).released).toEqual([]);
  });

  it("as the backstop, releases one session's items outside its access by the system", async () => {
    const { store, own, elsewhere } = await holding();
    // a1's workspace moved to beta's Paseo project on Paseo's side.
    const released = await store.releaseOutsideAccess("a1", { places: places({ a1: inFolder("prj_b") }), actor: SYSTEM });
    expect(keys(released)).toEqual(["ALP-1"]);
    expect((await store.history(own.id))[0]).toMatchObject({ type: "revoked", actor: SYSTEM });
    expect((await store.get(elsewhere.id))?.assignee?.agentId).toBe("a2");
  });

  it("names the holders a change to links needs places for", async () => {
    const { store } = await holding();
    expect(await store.holders()).toEqual(["a1", "a2"]);
  });
});

describe("/ptask's claim", () => {
  it("adds the item's project when the session's access does not cover it, in the same write", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.create({ title: "own", projectId: alpha }, USER);
    await store.create({ title: "other", projectId: beta }, USER);
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    const claimed = await store.claim("BET-1", session("a1"), false, USER, inFolder("prj_a"));
    expect([claimed.task.assignee?.agentId, claimed.added?.id]).toEqual(["a1", beta]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.sessionAccess).toEqual({ a1: added(beta) });
    expect((await store.claim("ALP-1", session("a1"), false, USER, inFolder("prj_a"))).added).toBeNull();
    expect((await store.access("a1")).access).toEqual(added(beta));
  });

  it("adds nothing when it is refused, or under all", async () => {
    const { store, beta, gamma } = await temp.board();
    await heldItem(store, beta, "a2");
    await expect(store.claim("BET-1", session("a1"), false, USER, inFolder("prj_a"))).rejects.toThrow(/assigned to another session/);
    await expect(store.claim("BET-9", session("a1"), false, USER, inFolder("prj_a"))).rejects.toThrow(/No item BET-9/);
    expect((await store.access("a1")).access).toBe("default");
    await store.setAccess("a1", { all: true });
    await store.create({ title: "other", projectId: gamma }, USER);
    expect((await store.claim("GAM-1", session("a1"), false, USER, inFolder("prj_a"))).added).toBeNull();
    expect((await store.access("a1")).access).toEqual({ all: true });
  });

  it("respects a project's default access: stays default when covered, materializes active defaults when widening, and refuses null place when widened defaults exist", async () => {
    const { store, alpha, beta, gamma, inbox } = await temp.board();
    await store.setProjectDefaultAccess(alpha, added(beta, inbox), { places: places({}), actor: USER });
    await store.archiveProject(inbox, USER);
    await store.create({ title: "in beta", projectId: beta }, USER);
    await store.create({ title: "in gamma", projectId: gamma }, USER);

    // Item covered by alpha's default leaves session in "default" mode without adding anything.
    expect((await store.claim("BET-1", session("a1"), false, USER, inFolder("prj_a"))).added).toBeNull();
    expect((await store.access("a1")).access).toBe("default");

    // Item outside alpha's default materializes active default targets (omitting archived inbox) + target.
    await store.setAccess("a1", "default");
    expect((await store.claim("GAM-1", session("a1"), false, USER, inFolder("prj_a"))).added?.id).toBe(gamma);
    expect(await store.access("a1")).toEqual({ set: true, access: added(beta, gamma) });
    // DB never has mode='default' alongside session_added_projects.
    expect(temp.sqlite().prepare("SELECT mode FROM session_grants WHERE agent_id = 'a1'").get()).toEqual({ mode: "custom" });

    // When Paseo fails to resolve place on a "default" session and any active linked project has widened defaults, refuse instead of stripping.
    await expect(store.claim("GAM-1", session("a2"), true, USER, null)).rejects.toThrow(/Could not verify this session's project/);
    expect((await store.access("a2")).access).toBe("default");
  });

  it("adds the item's project unless the access has it when the session's place is not known", async () => {
    const { store, alpha } = await temp.board();
    await store.create({ title: "own", projectId: alpha }, USER);
    expect((await store.claim("ALP-1", session("a1"), false, USER, null)).added?.id).toBe(alpha);
    expect((await store.claim("ALP-1", session("a1"), false, USER, GONE)).added).toBeNull();
    expect((await store.access("a1")).access).toEqual(added(alpha));
  });
});

describe("resolving where a holder is", () => {
  type Agent = { id: string; cwd: string; workspaceId?: string };
  /** Paseo's projects as the other tests list them, with these sessions and workspaces; `fails` names the calls that throw. */
  function paseoWith(agents: Agent[], workspaces: Record<string, string | null>, fails: { agent?: string; workspace?: string } = {}) {
    const paseo = {
      ...fakePaseo(),
      agents: {
        ref: (id: string) => ({
          refresh: async () => {
            if (id === fails.agent) throw new Error("connection lost");
            const agent = agents.find((candidate) => candidate.id === id);
            return agent ? { agent, project: null } : null;
          },
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => {
            if (id === fails.workspace) throw new Error("workspace lookup failed");
            return id in workspaces ? { projectId: workspaces[id] } : null;
          },
        }),
      },
    };
    return paseo as unknown as AgentToolContext["paseo"];
  }

  it("is gone for a session Paseo does not know, its workspace's Paseo project, or by its cwd without one", async () => {
    const paseo = paseoWith(
      [
        { id: "ws", cwd: "/work/alpha", workspaceId: "w1" },
        { id: "cwd", cwd: "/work/gamma/src" },
        { id: "nowhere", cwd: "/tmp/scratch" },
        { id: "unplaced", cwd: "/work/beta", workspaceId: "w_none" },
      ],
      { w1: "prj_b", w_none: null },
    );
    expect(await holderPlace(paseo, "missing")).toEqual(GONE);
    expect(await holderPlace(paseo, "ws")).toEqual(inFolder("prj_b"));
    expect(await holderPlace(paseo, "cwd")).toEqual(inFolder("prj_c"));
    expect(await holderPlace(paseo, "nowhere")).toEqual(inFolder(null));
    // A workspace Paseo names no project for leaves the cwd to decide, as for the session's own project.
    expect(await holderPlace(paseo, "unplaced")).toEqual(inFolder("prj_b"));
    expect(await holderPlaces(paseo, ["ws", "missing", "ws"])).toEqual(places({ ws: inFolder("prj_b"), missing: GONE }));
  });

  it("throws, naming the session, when a Paseo call fails, and does not fall back to the cwd", async () => {
    const agents = [
      { id: "a1", cwd: "/work/alpha", workspaceId: "w1" },
      { id: "a2", cwd: "/work/alpha" },
    ];
    const brokenWorkspace = paseoWith(agents, { w1: "prj_b" }, { workspace: "w1" });
    await expect(holderPlace(brokenWorkspace, "a1")).rejects.toThrow(/session a1.*workspace lookup failed/);
    await expect(holderPlaces(brokenWorkspace, ["a2", "a1"])).rejects.toThrow(/session a1/);
    await expect(holderPlace(paseoWith(agents, {}, { agent: "a2" }), "a2")).rejects.toThrow(/session a2.*connection lost/);
  });
});

describe("project default access", () => {
  const noPlaces = { places: places({}), actor: USER };

  it("persists own, selected (preserving order) and all, rejects invalid targets, and survives reopen and archive/restore", async () => {
    const { store, alpha, beta, gamma } = await temp.board();
    // Self, missing project, and newly added archived project are refused.
    await expect(store.setProjectDefaultAccess(alpha, added(alpha), noPlaces)).rejects.toThrow(/already includes itself/);
    await expect(store.setProjectDefaultAccess(alpha, added("tp_missing" as TaskProjectId), noPlaces)).rejects.toThrow(/does not exist/);
    await store.archiveProject(gamma, USER);
    await expect(store.setProjectDefaultAccess(alpha, added(gamma), noPlaces)).rejects.toThrow(/gamma is archived/);
    await store.restoreProject(gamma);

    // Selected targets persist in order, deduplicated; unchanged writes nothing.
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await store.setProjectDefaultAccess(alpha, added(gamma, beta, gamma), noPlaces);
    await store.setProjectDefaultAccess(alpha, added(beta, gamma), noPlaces);
    expect(pushed).toHaveLength(1);
    expect((await store.projects()).find((p) => p.id === alpha)?.defaultAccess).toEqual(added(gamma, beta));

    // Archiving a target keeps it in defaultAccess and allows keeping it when editing other targets.
    await store.archiveProject(gamma, USER);
    await store.setProjectDefaultAccess(alpha, added(gamma), noPlaces);
    expect((await store.projects()).find((p) => p.id === alpha)?.defaultAccess).toEqual(added(gamma));
    await store.restoreProject(gamma);

    // Archiving the source project preserves defaultAccess across restore, and refuses edits while archived.
    await store.setProjectDefaultAccess(alpha, { all: true }, noPlaces);
    await store.archiveProject(alpha, USER);
    await expect(store.setProjectDefaultAccess(alpha, OWN_ONLY, noPlaces)).rejects.toThrow(/alpha is archived/);
    await store.restoreProject(alpha);
    expect((await store.projects()).find((p) => p.id === alpha)?.defaultAccess).toEqual({ all: true });

    // Survives reopening the database.
    store.close();
    const reopened = temp.open();
    expect((await reopened.projects()).find((p) => p.id === alpha)?.defaultAccess).toEqual({ all: true });
  });

  it("needs no places when widening, and when narrowing releases only default sessions in that project", async () => {
    const { store, alpha, beta, gamma } = await temp.board();
    await store.setProjectDefaultAccess(alpha, added(beta, gamma), noPlaces);
    await store.setProjectDefaultAccess(gamma, added(beta), noPlaces);
    // a1 is a "default" session in alpha holding BET-1 and GAM-1; a2 is an explicit override in alpha holding BET-2;
    // a3 is a "default" session in gamma holding BET-3 (unrelated to alpha's default).
    const bet1 = await heldItem(store, beta, "a1", "b1");
    const gam1 = await heldItem(store, gamma, "a1", "g1");
    await store.setAccess("a2", added(beta));
    const bet2 = await heldItem(store, beta, "a2", "b2");
    const bet3 = await heldItem(store, beta, "a3", "b3");

    // Narrowing from a selected list only requests places for holders of dropped targets, not unrelated projects.
    const gam2 = await heldItem(store, gamma, "a4", "unrelated gamma own");
    // alpha currently has [beta, gamma]; narrowing to [gamma] drops only beta, so a4 (holding GAM-2) is not requested.
    try {
      await store.setProjectDefaultAccess(alpha, added(gamma), { places: places({}), actor: USER, dryRun: true });
      expect.unreachable("should have thrown NeedsHolderPlaces");
    } catch (err) {
      expect(err).toBeInstanceOf(NeedsHolderPlaces);
      expect((err as NeedsHolderPlaces).holders).toEqual(["a1", "a3"]);
    }
    expect((await store.get(gam2.id))?.assignee?.agentId).toBe("a4");

    // Widening alpha to all needs no places and releases nothing.
    expect((await store.setProjectDefaultAccess(alpha, { all: true }, noPlaces)).released).toEqual([]);

    // Narrowing from all to [gamma]: dry run previews only a1's BET-1.
    const where = places({ a1: inFolder("prj_a"), a3: inFolder("prj_c") });
    const preview = await store.setProjectDefaultAccess(alpha, added(gamma), { places: where, actor: USER, dryRun: true });
    expect(keys(preview.released)).toEqual(["BET-1"]);
    expect((await store.get(bet1.id))?.assignee?.agentId).toBe("a1");

    // Real narrowing releases only a1's BET-1; a1 keeps GAM-1, overridden a2 keeps BET-2, and gamma's a3 keeps BET-3.
    const real = await store.setProjectDefaultAccess(alpha, added(gamma), { places: where, actor: USER });
    expect(keys(real.released)).toEqual(["BET-1"]);
    expect((await store.get(bet1.id))?.assignee).toBeNull();
    expect((await store.history(bet1.id))[0]).toMatchObject({ type: "revoked", actor: USER });
    expect((await store.get(gam1.id))?.assignee?.agentId).toBe("a1");
    expect((await store.get(bet2.id))?.assignee?.agentId).toBe("a2");
    expect((await store.get(bet3.id))?.assignee?.agentId).toBe("a3");
  });

  it("releases cross-project items held via default access when the source project is archived", async () => {
    const { store, alpha, beta } = await temp.board();
    await store.setProjectDefaultAccess(alpha, added(beta), noPlaces);
    const ownItem = await heldItem(store, alpha, "a1", "own");
    const viaDefault = await heldItem(store, beta, "a1", "via default");
    await store.setAccess("a2", added(beta));
    const viaOverride = await heldItem(store, beta, "a2", "via override");

    // Without places, archiveProject signals NeedsHolderPlaces for a1.
    await expect(store.archiveProject(alpha, USER)).rejects.toThrow(NeedsHolderPlaces);

    const where = places({ a1: inFolder("prj_a") });
    const preview = await store.archiveProjectReleasing(alpha, { places: where, actor: USER, dryRun: true });
    expect(keys(preview.released)).toEqual(["BET-1"]);
    expect((await store.get(viaDefault.id))?.assignee?.agentId).toBe("a1");

    const done = await store.archiveProjectReleasing(alpha, { places: where, actor: USER });
    expect(done.result.archivedAt).not.toBeNull();
    expect(keys(done.released)).toEqual(["BET-1"]);
    // Cross-project item revoked; overridden a2 keeps its item; alpha's own item released on archive.
    expect((await store.get(viaDefault.id))?.assignee).toBeNull();
    expect((await store.history(viaDefault.id))[0]).toMatchObject({ type: "revoked", actor: USER });
    expect((await store.get(viaOverride.id))?.assignee?.agentId).toBe("a2");
    await store.restoreProject(alpha);
    expect((await store.get(ownItem.id))?.assignee).toBeNull();
    expect((await store.history(ownItem.id))[0]).toMatchObject({ type: "released", actor: USER });
  });

  it("relinking or unlinking a folder updates a default session's effective access and releases lost items", async () => {
    const { store, alpha, beta, gamma } = await temp.board();
    await store.setProjectDefaultAccess(alpha, added(beta), noPlaces);
    const bet1 = await heldItem(store, beta, "a1", "b1");
    // Replacing alpha's folder drops a1's default access to beta and revokes BET-1.
    const where = places({ a1: inFolder("prj_a") });
    const unlinked = await store.linkProjectReleasing(alpha, paseoId("new"), { places: where, actor: USER });
    expect(keys(unlinked.released)).toEqual(["BET-1"]);
    expect((await store.get(bet1.id))?.assignee).toBeNull();

    // Linking prj_a to gamma (which also defaults to beta) lets a1 keep a newly held BET-2 when moved from alpha to gamma.
    await store.linkProjectReleasing(alpha, paseoId("prj_a"), { places: places({}), actor: USER });
    await store.linkProjectReleasing(alpha, paseoId("new"), { places: where, actor: USER });
    await store.setProjectDefaultAccess(gamma, added(beta), noPlaces);
    const bet2 = await heldItem(store, beta, "a1", "b2");
    const moved = await store.linkProjectReleasing(gamma, paseoId("prj_a"), { places: where, actor: USER });
    expect(moved.released).toEqual([]);
    expect((await store.get(bet2.id))?.assignee?.agentId).toBe("a1");
  });

  it("keeps explicit overrides isolated from successor project defaults when inheritAccess runs before inherit", async () => {
    const { store, alpha, beta, gamma } = await temp.board();
    await store.setProjectDefaultAccess(alpha, added(beta), noPlaces);
    // Predecessor explicitly overrode to gamma only (excluding alpha's default beta) and holds GAM-1.
    await store.setAccess("old", added(gamma));
    await heldItem(store, gamma, "old");
    await store.inheritAccess("old", "new");
    await store.inherit("old", session("new"), inFolder("prj_a"));
    // Successor inherits gamma only, never leaking beta from alpha's default.
    expect(await store.access("new")).toEqual({ set: true, access: added(gamma) });
  });
});
