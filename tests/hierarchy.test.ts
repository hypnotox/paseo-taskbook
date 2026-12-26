import { readTree } from "paseo-plugin-core/contracts/better-projects";
import { describe, expect, it } from "vitest";
import { boardFilter, creationFolders, keyHint, projectHierarchy, projectKeyInput } from "../client/better-projects";
import { OWN_ONLY } from "../shared/projects.ts";
import { link, paseoId, tempStores } from "./helpers.ts";

const temp = tempStores();
const org = {
  projects: {
    prj_a: { key: " um " },
    prj_b: { parent: "f:design", key: "alp" },
    prj_c: { parent: "p:prj_b" },
    extra: { parent: "p:prj_a" },
  },
  folders: { design: { parent: "p:extra", name: "Design" } },
};

describe("Better Projects on this host", () => {
  it("uses only the selected host's available tree and strips unrelated settings", () => {
    const hosts = new Map([
      ["one", { unavailable: false, org }],
      ["two", { unavailable: false, org: { projects: { prj_a: { key: "OTHER" } }, folders: {} } }],
      ["stale", { unavailable: true, org }],
      ["bad", { unavailable: false, org: { projects: { prj_a: { key: 42 } }, folders: {} } }],
    ]);
    const tree = readTree(hosts, "one");
    expect(tree?.projects.prj_a?.key).toBe(" um ");
    expect(tree?.folders.design).toEqual({ parent: "p:extra" });
    expect(readTree(hosts, "two")?.projects.prj_a?.key).toBe("OTHER");
    for (const id of ["absent", "bad", "stale"]) expect(readTree(hosts, id)).toBeNull();
    expect(readTree(undefined, "one")).toBeNull();
  });

  it("sends a free key for creation unless the user overrides it, keeping the server's fallback otherwise", async () => {
    const { store } = await temp.board();
    const projects = await store.projects();
    const hint = keyHint(org, paseoId("prj_a"), projects);
    expect(hint).toEqual({ key: "UM", owner: null });
    expect(projectKeyInput(null, hint)).toBe("UM");
    expect(projectKeyInput("", hint)).toBe("UM");
    expect(projectKeyInput("OTHER", hint)).toBe("OTHER");
    expect(projectKeyInput(null, null)).toBeUndefined();
    expect(keyHint(null, paseoId("prj_a"), projects)).toBeNull();
    expect(keyHint({ ...org, projects: { bad: { key: "A-B" } } }, paseoId("bad"), projects)).toBeNull();
  });

  it("offers all folders without a project board, even with a meta board, a reserved key or no tree", async () => {
    const { store, beta, inbox } = await temp.board();
    await link(store, inbox, "other");
    const projects = await store.projects();
    const folders = ["prj_a", "other", "taken", "blank"].map((id) => ({ id: paseoId(id), name: id, rootPath: `/work/${id}` }));
    const tree = { ...org, projects: { ...org.projects, other: { key: "OK" }, taken: { key: "bet" } } };
    expect(creationFolders(tree, folders, projects)).toEqual([
      { folder: folders[1], hint: { key: "OK", owner: null } },
      { folder: folders[2], hint: { key: "BET", owner: projects.find((p) => p.id === beta) } },
      { folder: folders[3], hint: null },
    ]);
    expect(creationFolders(null, folders, projects)).toEqual(folders.slice(1).map((folder) => ({ folder, hint: null })));
  });

  it("identifies matching boards, including aliases and archived reservations, without reusing their keys", async () => {
    const { store, alpha } = await temp.board();
    const projects = await store.projects();
    const current = projects.find((p) => p.id === alpha);
    if (!current) throw new Error("Missing alpha");
    const former = { ...current, key: "NEW", formerKeys: ["ALP"] };
    for (const owner of [current, former, { ...former, archivedAt: "2026-03-04" }]) {
      const match = keyHint(org, paseoId("prj_b"), [owner]);
      expect(match).toEqual({ key: "ALP", owner });
      expect(projectKeyInput(null, match)).toBeUndefined();
    }
  });
});

describe("board families", () => {
  it("follows actual links through folders and unlinked projects, keeping the nearest parent and every descendant", async () => {
    const { store, alpha, beta, gamma, inbox } = await temp.board();
    const projects = await store.projects();
    const tree = projectHierarchy(org, projects);
    expect(tree.get(alpha)?.children).toEqual(new Set([beta]));
    expect(tree.get(beta)?.parents).toEqual(new Set([alpha]));
    expect(tree.get(gamma)?.parents).toEqual(new Set([beta]));
    expect(tree.get(alpha)?.descendants).toEqual(new Set([beta, gamma]));
    expect(tree.has(inbox)).toBe(false);
    expect(projectHierarchy(null, projects).size).toBe(0);
    for (const project of projects) expect(project.defaultAccess).toEqual(OWN_ONLY);
    const archived = projects.map((p) => (p.id === beta ? { ...p, archivedAt: "2026-03-04" } : p));
    expect(projectHierarchy(org, archived).get(alpha)?.children).toEqual(new Set([gamma]));
  });

  it("keeps overlapping meta boards out of the tree and combines only their direct project boards", async () => {
    const { store, alpha, beta, gamma, inbox } = await temp.board();
    const sibling = await store.createProject({ name: "Planning", kind: "meta" });
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    await link(store, inbox, "extra");
    await link(store, sibling.id, "prj_b");
    const projects = await store.projects();
    const tree = projectHierarchy(org, projects);
    expect(tree.get(alpha)?.descendants).toEqual(new Set([beta, gamma]));
    expect(tree.has(inbox)).toBe(false);
    expect(tree.has(sibling.id)).toBe(false);
    for (const hierarchy of [tree, projectHierarchy(null, projects)]) {
      expect(boardFilter(projects, hierarchy, inbox, false).ids).toEqual(new Set([inbox]));
      expect(boardFilter(projects, hierarchy, inbox, true)).toMatchObject({ ids: new Set([inbox, alpha, beta]), additionalCount: 2 });
      expect(boardFilter(projects, hierarchy, sibling.id, true).ids).toEqual(new Set([sibling.id, beta]));
    }
    const archived = projects.map((p) => (p.id === beta ? { ...p, archivedAt: "2026-03-04" } : p));
    expect(boardFilter(archived, tree, inbox, true)).toMatchObject({ ids: new Set([inbox, alpha]), additionalCount: 1 });
  });

  it("never follows malformed cycles or counts a board as its own child", async () => {
    const { store, alpha } = await temp.board();
    const projects = await store.projects();
    const loop = { ...org, folders: { design: { parent: "p:prj_b" } } };
    expect(projectHierarchy(loop, projects).has(alpha)).toBe(false);
    expect(projectHierarchy({ ...org, projects: { prj_a: { parent: "p:prj_a" } } }, projects).size).toBe(0);
  });

  it("keeps an empty parent selectable and limits the combined list to its subtree", async () => {
    const { store, alpha, beta, gamma, inbox } = await temp.board();
    const projects = await store.projects();
    const tree = projectHierarchy(org, projects);
    const withArchive = projects.map((p) => (p.id === beta ? { ...p, archivedAt: "2026-03-04" } : p));
    expect(boardFilter(withArchive, new Map(), null, false).choices.map((p) => p.id)).toEqual([alpha, gamma, inbox]);
    const all = boardFilter(projects, tree, null, false);
    expect(all.choices.map((p) => p.id)).toEqual([alpha, beta, gamma, inbox]);
    expect(all.ids).toBeNull();
    expect(boardFilter(projects, tree, alpha, false).ids).toEqual(new Set([alpha]));
    expect(boardFilter(projects, tree, alpha, true).ids).toEqual(new Set([alpha, beta, gamma]));
    expect(boardFilter(projects, new Map(), alpha, true).ids).toEqual(new Set([alpha]));
  });
});
