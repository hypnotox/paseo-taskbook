import { describe, expect, it } from "vitest";
import { newItemStart } from "../client/projects.ts";
import { paseoProjectAt, sessionProject } from "../server/projects.ts";
import {
  nameProblem,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  projectOfPaseo,
  type TaskProjectId,
  taskProjectIdSchema,
} from "../shared/projects.ts";
import { type CreateInput, USER } from "../shared/tasks.ts";
import { fakePaseo, paseoId, tempStores, toolContext } from "./helpers.ts";

const temp = tempStores();

const project = (name: string, links: string[] = []): Project => ({
  id: taskProjectIdSchema.parse(`tp_${name}`),
  name,
  key: name.slice(0, 3).toUpperCase(),
  formerKeys: [],
  next: 1,
  nextNote: 1,
  links: links.map((id) => ({ paseoProjectId: paseoId(id), name: null, rootPath: null })),
});

describe("the two kinds of project id", () => {
  it("are told apart by the compiler, also in what a request takes", () => {
    const paseo = paseoId("prj_a");
    const own = taskProjectIdSchema.parse("tp_a");
    // @ts-expect-error a Paseo project's id is no task project's id
    const mixed: TaskProjectId = paseo;
    // @ts-expect-error nor is a task project's id a Paseo project's
    const reversed: PaseoProjectId = own;
    // @ts-expect-error a plain string is neither until it is parsed
    const plain: TaskProjectId = "tp_a";
    // @ts-expect-error an item cannot be created in a Paseo project
    const input: CreateInput = { title: "x", projectId: paseo };
    expect([mixed, reversed, plain, input.projectId]).toEqual(["prj_a", "tp_a", "tp_a", "prj_a"]);
  });
});

describe("the task project of a Paseo project", () => {
  const projects = [project("webshop", ["prj_main", "prj_second_checkout"]), project("docs", ["prj_docs"]), project("empty")];

  it("is the one linked to it, also for the second of two checkouts", () => {
    expect(projectOfPaseo(projects, paseoId("prj_main"))).toMatchObject({ kind: "linked", project: { name: "webshop" } });
    expect(projectOfPaseo(projects, paseoId("prj_second_checkout"))).toMatchObject({ kind: "linked", project: { name: "webshop" } });
    expect(projectOfPaseo(projects, paseoId("prj_docs"))).toMatchObject({ kind: "linked", project: { name: "docs" } });
  });

  it("is none, by cause, without a link and without a Paseo project", () => {
    expect(projectOfPaseo(projects, paseoId("prj_other"))).toEqual({ kind: "unlinked", paseoProjectId: "prj_other" });
    expect(projectOfPaseo(projects, null)).toEqual({ kind: "none" });
    // A task project's own id is no Paseo project id.
    expect(projectOfPaseo(projects, paseoId("tp_webshop")).kind).toBe("unlinked");
  });
});

describe("the Paseo project of a folder", () => {
  const listed = (entries: Record<string, string>): PaseoProject[] =>
    Object.entries(entries).map(([id, rootPath]) => ({ id: paseoId(id), name: id, rootPath }));

  it("is the one whose root holds it, the deepest when roots nest", () => {
    const projects = listed({ prj_outer: "/work/mono", prj_inner: "/work/mono/packages/app", prj_other: "/work/other" });
    expect(paseoProjectAt(projects, "/work/mono")?.id).toBe("prj_outer");
    expect(paseoProjectAt(projects, "/work/mono/docs")?.id).toBe("prj_outer");
    expect(paseoProjectAt(projects, "/work/mono/packages/app/src")?.id).toBe("prj_inner");
    expect(paseoProjectAt([...projects].reverse(), "/work/mono/packages/app")?.id).toBe("prj_inner");
  });

  it("is none outside every root, also beside a root with the same prefix", () => {
    const projects = listed({ prj_outer: "/work/mono" });
    expect(paseoProjectAt(projects, "/work/monorepo")).toBeNull();
    expect(paseoProjectAt(projects, "/tmp")).toBeNull();
  });
});

describe("a session's project", () => {
  const of = (cwd: string, workspaces: Record<string, string> = {}, workspaceId: string | null = null) => {
    const { paseo, agent } = toolContext("a1", cwd, fakePaseo({}, workspaces), workspaceId);
    return { paseo, agent };
  };

  it("is the one linked to the Paseo project that holds its cwd", async () => {
    const { store, alpha } = await temp.board();
    const { paseo, agent } = of("/work/alpha/src");
    expect(await sessionProject(paseo, agent, store)).toMatchObject({ kind: "linked", project: { id: alpha } });
  });

  it("is its workspace's before its cwd's", async () => {
    const { store, beta } = await temp.board();
    const { paseo, agent } = of("/work/alpha", { ws1: "prj_b" }, "ws1");
    expect(await sessionProject(paseo, agent, store)).toMatchObject({ kind: "linked", project: { id: beta } });
    // A workspace Paseo cannot find leaves the cwd to decide.
    const gone = of("/work/alpha", {}, "ws_gone");
    expect(await sessionProject(gone.paseo, gone.agent, store)).toMatchObject({ kind: "linked", project: { name: "alpha" } });
  });

  it("is the same for two checkouts linked to one project, which share its items and key", async () => {
    const { store, alpha } = await temp.board();
    await store.linkProject(alpha, paseoId("prj_b"));
    const first = of("/work/alpha");
    const second = of("/work/beta");
    expect(await sessionProject(second.paseo, second.agent, store)).toEqual(await sessionProject(first.paseo, first.agent, store));
    expect((await store.create({ title: "from either", projectId: alpha }, USER)).key).toBe("ALP-1");
  });

  it("is none, by cause, in a Paseo project without a link and in no Paseo project", async () => {
    const { store } = await temp.board();
    await store.unlinkProject(paseoId("prj_c"));
    const unlinked = of("/work/gamma");
    expect(await sessionProject(unlinked.paseo, unlinked.agent, store)).toEqual({ kind: "unlinked", paseoProjectId: "prj_c" });
    const outside = of("/tmp/scratch");
    expect(await sessionProject(outside.paseo, outside.agent, store)).toEqual({ kind: "none" });
  });

  it("follows a link made while the session runs", async () => {
    const store = temp.open();
    const { paseo, agent } = of("/work/alpha");
    expect((await sessionProject(paseo, agent, store)).kind).toBe("unlinked");
    const { id } = await store.createProject({ name: "later" });
    await store.linkProject(id, paseoId("prj_a"));
    expect(await sessionProject(paseo, agent, store)).toMatchObject({ kind: "linked", project: { id } });
  });

  it("fills in the links' names and root paths from Paseo's list", async () => {
    const { store, alpha } = await temp.board();
    const linkOf = async () => (await store.projects()).find((candidate) => candidate.id === alpha)?.links[0];
    expect(await linkOf()).toEqual({ paseoProjectId: "prj_a", name: null, rootPath: null });
    const { paseo, agent } = of("/tmp/scratch");
    await sessionProject(paseo, agent, store);
    expect(await linkOf()).toEqual({ paseoProjectId: "prj_a", name: "alpha", rootPath: "/work/alpha" });
  });
});

describe("a project's name", () => {
  it("is refused when empty, reserved or another project's, without regard to case", () => {
    expect(nameProblem("  ", [])).toMatch(/needs a name/);
    for (const reserved of ["all", "Own", " CURRENT "]) expect(nameProblem(reserved, [])).toMatch(/reserved/);
    expect(nameProblem("WebShop", ["webshop"])).toMatch(/already named/);
    expect(nameProblem(" webshop ", ["Webshop"])).toMatch(/already named/);
    expect(nameProblem("webshop 2", ["webshop"])).toBeNull();
    expect(nameProblem("global", [])).toBeNull();
  });
});

describe("a new item's project in the apps", () => {
  const projects = [project("webshop"), project("docs")];
  const [webshop] = projects;

  it("is the one the place names", () => {
    expect(newItemStart(projects, webshop?.id ?? null)).toEqual({ kind: "ready", projectId: webshop?.id });
  });

  it("is picked first where the place names none, or one that is no project", () => {
    expect(newItemStart(projects, null)).toEqual({ kind: "pick", projects });
    expect(newItemStart(projects, taskProjectIdSchema.parse("tp_gone"))).toEqual({ kind: "pick", projects });
  });

  it("is the only project without asking", () => {
    expect(newItemStart([project("docs")], null)).toEqual({ kind: "ready", projectId: "tp_docs" });
  });

  it("cannot be had while no project exists", () => {
    expect(newItemStart([], null)).toEqual({ kind: "none" });
    expect(newItemStart([], taskProjectIdSchema.parse("tp_gone"))).toEqual({ kind: "none" });
  });
});
