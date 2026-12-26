import { describe, expect, it } from "vitest";
import {
  accessFace,
  entryFace,
  existingProject,
  folderDefault,
  folderEntry,
  folderRows,
  linkableMetaBoards,
  linkRows,
  matchesProject,
  newItemStart,
  projectsList,
  suggestedKey,
} from "../client/projects.ts";
import { noProjectReason, paseoProjectAt, sessionProject } from "../server/projects.ts";
import {
  nameProblem,
  OWN_ONLY,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  projectOfPaseo,
  type TaskProjectId,
  taskProjectIdSchema,
} from "../shared/projects.ts";
import { type CreateInput, USER } from "../shared/tasks.ts";
import { createFor, fakePaseo, link, paseoId, tempStores, toolContext } from "./helpers.ts";

const temp = tempStores();

const project = (name: string, links: string[] = []): Project => ({
  kind: links.length === 1 ? "project" : "meta",
  id: taskProjectIdSchema.parse(`tp_${name}`),
  name,
  key: name.slice(0, 3).toUpperCase(),
  formerKeys: [],
  next: 1,
  nextNote: 1,
  links: links.map((id) => ({ paseoProjectId: paseoId(id), name: null, rootPath: null })),
  defaultAccess: OWN_ONLY,
  archivedAt: null,
});

/** The project as archived. */
const archived = (active: Project): Project => ({ ...active, archivedAt: "2026-12-01T00:00:00.000Z" });

/** A folder as Paseo lists it, rooted at `/work/<name>`. */
const folder = (id: string, name: string): PaseoProject => ({ id: paseoId(id), name, rootPath: `/work/${name}` });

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
  const projects = [
    project("meta", ["prj_main", "prj_second_checkout"]),
    project("webshop", ["prj_main"]),
    project("docs", ["prj_docs"]),
    project("empty"),
  ];

  it("uses the project board and ignores overlapping meta boards", () => {
    expect(projectOfPaseo(projects, paseoId("prj_main"))).toMatchObject({ kind: "linked", project: { name: "webshop" } });
    expect(projectOfPaseo(projects, paseoId("prj_second_checkout"))).toMatchObject({ kind: "unlinked" });
    expect(projectOfPaseo(projects, paseoId("prj_docs"))).toMatchObject({ kind: "linked", project: { name: "docs" } });
  });

  it("is none, by cause, without a link and without a Paseo project", () => {
    expect(projectOfPaseo(projects, paseoId("prj_other"))).toEqual({ kind: "unlinked", paseoProjectId: "prj_other" });
    expect(projectOfPaseo(projects, null)).toEqual({ kind: "none" });
    // A task project's own id is no Paseo project id.
    expect(projectOfPaseo(projects, paseoId("tp_webshop")).kind).toBe("unlinked");
  });

  it("is none while the linked project is archived, and names that project", () => {
    const docs = archived(project("docs", ["prj_docs"]));
    const resolution = projectOfPaseo([project("webshop", ["prj_main"]), docs], paseoId("prj_docs"));
    expect(resolution).toEqual({ kind: "archived", project: docs, paseoProjectId: "prj_docs" });
    expect(projectOfPaseo([docs], paseoId("prj_main"))).toEqual({ kind: "unlinked", paseoProjectId: "prj_main" });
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

  it("keeps the session's project board when a meta board spans two checkouts", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    const first = of("/work/alpha");
    const second = of("/work/beta");
    expect(await sessionProject(first.paseo, first.agent, store)).toMatchObject({ kind: "linked", project: { id: alpha } });
    expect(await sessionProject(second.paseo, second.agent, store)).toMatchObject({ kind: "linked", project: { id: beta } });
    expect((await store.create({ title: "from either", projectId: inbox }, USER)).key).toBe("T-1");
  });

  it("is none, by cause, in a Paseo project without a link and in no Paseo project", async () => {
    const store = temp.open();
    const unlinked = of("/work/gamma");
    expect(await sessionProject(unlinked.paseo, unlinked.agent, store)).toEqual({ kind: "unlinked", paseoProjectId: "prj_c" });
    const outside = of("/tmp/scratch");
    expect(await sessionProject(outside.paseo, outside.agent, store)).toEqual({ kind: "none" });
  });

  it("keeps the archived project board's reservation until restored", async () => {
    const { store, alpha, beta } = await temp.board();
    const { paseo, agent } = of("/work/alpha/src");
    await store.archiveProject(alpha, USER);
    await expect(link(store, beta, "prj_a")).rejects.toThrow();
    const resolution = await sessionProject(paseo, agent, store);
    expect(resolution).toMatchObject({ kind: "archived", project: { id: alpha, name: "alpha" }, paseoProjectId: "prj_a" });
    await store.restoreProject(alpha);
    expect(await sessionProject(paseo, agent, store)).toMatchObject({ kind: "linked", project: { id: alpha } });
  });

  it("is told to its tools by cause when it has none", () => {
    expect(noProjectReason({ kind: "none" }, "/tmp/scratch")).toBe(
      "Your cwd /tmp/scratch is in no Paseo project, so this session has no task project.",
    );
    expect(noProjectReason({ kind: "unlinked", paseoProjectId: paseoId("prj_a") }, "/work/alpha")).toBe(
      "This session's folder has no project board. The user can create one in the Paseo app.",
    );
    const resolution = { kind: "archived", project: archived(project("Web shop")), paseoProjectId: paseoId("prj_a") } as const;
    expect(noProjectReason(resolution, "/work/alpha")).toBe(
      "This session's folder is linked to the archived project Web shop. The user can restore it in the Paseo app.",
    );
  });

  it("follows a link made while the session runs", async () => {
    const store = temp.open();
    const { paseo, agent } = of("/work/alpha");
    expect((await sessionProject(paseo, agent, store)).kind).toBe("unlinked");
    const { id } = await createFor(store, { name: "later", paseoProjectId: paseoId("prj_a") });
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

  it("is never an archived project: those are not offered, not taken from the place, and do not count", () => {
    const old = archived(project("old"));
    expect(newItemStart([...projects, old], null)).toEqual({ kind: "pick", projects });
    expect(newItemStart([...projects, old], old.id)).toEqual({ kind: "pick", projects });
    expect(newItemStart([project("docs"), old], old.id)).toEqual({ kind: "ready", projectId: "tp_docs" });
    expect(newItemStart([old], old.id)).toEqual({ kind: "none" });
  });
});

describe("the board's project filter", () => {
  const projects = [project("webshop"), project("docs")];

  it("is the project a screen param names", () => {
    expect(existingProject(projects, taskProjectIdSchema.parse("tp_docs"))?.name).toBe("docs");
  });

  it("is none for a param that names no existing project, as without a param", () => {
    expect(existingProject(projects, taskProjectIdSchema.parse("tp_gone"))).toBeNull();
    expect(existingProject(projects, taskProjectIdSchema.parse("prj_a"))).toBeNull();
    expect(existingProject(projects, null)).toBeNull();
    expect(existingProject([], taskProjectIdSchema.parse("tp_docs"))).toBeNull();
  });

  it("is none for a param that names an archived project, whose items are shown nowhere", () => {
    const old = archived(project("old"));
    expect(existingProject([...projects, old], old.id)).toBeNull();
  });
});

describe("the folder picker", () => {
  const webshop = project("webshop", ["prj_main"]);
  const docs = archived(project("docs", ["prj_docs"]));
  const shared = project("shared", ["prj_main", "prj_second"]);
  const empty = project("empty");
  const projects = [shared, webshop, docs, empty];
  // Two checkouts share a name; only the root path tells them apart.
  const listed = [folder("prj_main", "shop"), folder("prj_docs", "docs"), { ...folder("prj_second", "shop"), rootPath: "/work/shop-2" }];

  it("offers a replacement only where no active or archived project board owns the folder", () => {
    expect(folderRows(listed, projects, webshop, null)).toEqual([{ folder: listed[2], hint: null }]);
    expect(folderRows([], projects, webshop, null)).toEqual([]);
  });

  it("can add any folder to a meta board once, even alongside an archived project board", () => {
    expect(folderRows(listed, projects, empty, null).map((row) => row.folder)).toEqual(listed);
    expect(folderRows(listed, projects, shared, null)).toEqual([{ folder: listed[1], hint: null }]);
  });

  it("offers only active, unlinked meta boards from a folder", () => {
    expect(linkableMetaBoards([...projects, archived(project("archived"))], paseoId("prj_second"))).toEqual([empty]);
    expect(linkableMetaBoards(projects, paseoId("prj_docs"))).toEqual([shared, empty]);
  });
});

describe("the projects list", () => {
  const webshop = project("webshop", ["prj_main"]);
  const docs = project("docs");
  const old = archived(project("old", ["prj_old"]));
  const empty = archived(project("emptied"));
  const projects = [docs, empty, old, webshop];
  const counts = [{ projectId: old.id, onBoard: 3, archived: 12 }];

  it("shows archived projects apart from the others, each with its item counts", () => {
    expect(projectsList(projects, counts, "")).toEqual({
      active: [docs, webshop],
      archived: [
        { project: empty, onBoard: 0, archived: 0 },
        { project: old, onBoard: 3, archived: 12 },
      ],
    });
  });

  it("narrows both parts by the search", () => {
    expect(projectsList(projects, counts, "old")).toEqual({ active: [], archived: [{ project: old, onBoard: 3, archived: 12 }] });
    expect(projectsList(projects, counts, "docs")).toEqual({ active: [docs], archived: [] });
    expect(projectsList(projects, counts, "nothing")).toEqual({ active: [], archived: [] });
  });
});

describe("a project's links in the projects list", () => {
  const linked: Project = {
    ...project("webshop"),
    links: [
      { paseoProjectId: paseoId("prj_main"), name: "shop", rootPath: "/work/shop" },
      { paseoProjectId: paseoId("prj_gone"), name: "old checkout", rootPath: null },
      { paseoProjectId: paseoId("prj_unread"), name: null, rootPath: null },
    ],
  };

  it("are dangling when Paseo no longer lists their folder, with the last-known name and path, either of which may be unknown", () => {
    expect(linkRows(linked, [folder("prj_main", "shop"), folder("prj_other", "other")])).toEqual([
      { paseoProjectId: "prj_main", name: "shop", rootPath: "/work/shop", dangling: false },
      { paseoProjectId: "prj_gone", name: "old checkout", rootPath: null, dangling: true },
      { paseoProjectId: "prj_unread", name: null, rootPath: null, dangling: true },
    ]);
  });

  it("are not called dangling while Paseo's list is not known", () => {
    expect(linkRows(linked, null).map((row) => row.dangling)).toEqual([false, false, false]);
  });

  it("are none for a project without links", () => {
    expect(linkRows(project("empty"), [])).toEqual([]);
  });

  it("shows each folder's creation default and resets a meta preference independently", () => {
    const main = project("shop", ["prj_main"]);
    const meta = {
      ...linked,
      links: linked.links.map((link) => ({ ...link, isDefault: link.paseoProjectId === "prj_main" ? (true as const) : undefined })),
    };
    const projects = [main, meta];
    expect(folderDefault(projects, main, paseoId("prj_main"))).toEqual({ current: meta, action: { label: "Make default", id: null } });
    expect(folderDefault(projects, meta, paseoId("prj_main"))).toEqual({ current: meta, action: { label: "Reset default", id: null } });
    expect(folderDefault(projects, meta, paseoId("prj_unread"))).toEqual({ current: null, action: { label: "Make default", id: meta.id } });
    expect(folderDefault([main, linked], linked, paseoId("prj_main"))).toEqual({
      current: main,
      action: { label: "Make default", id: linked.id },
    });
    expect(folderDefault([main, linked], main, paseoId("prj_main"))).toEqual({ current: main, action: null });
  });
});

describe("what a folder's pill and New workspace field offer", () => {
  const webshop = project("webshop", ["prj_main"]);

  it("is the linked project's tasks, with or without held items", () => {
    const linked = projectOfPaseo([webshop], paseoId("prj_main"));
    expect(folderEntry(linked, 0, true)).toEqual({ kind: "project", project: webshop });
    expect(folderEntry(linked, 2, true)).toEqual({ kind: "project", project: webshop });
  });

  it("is linking or creating a project in a Paseo project without a link", () => {
    const unlinked = projectOfPaseo([webshop], paseoId("prj_other"));
    expect(folderEntry(unlinked, 0, true)).toEqual({ kind: "link", paseoProjectId: "prj_other" });
    expect(folderEntry(unlinked, 1, true)).toEqual({ kind: "link", paseoProjectId: "prj_other" });
  });

  it("is nothing in no Paseo project, unless the session holds an item", () => {
    const none = projectOfPaseo([webshop], null);
    expect(folderEntry(none, 0, true)).toEqual({ kind: "hidden" });
    expect(folderEntry(none, 1, true)).toEqual({ kind: "session" });
  });

  it("is the archived project by name, with Restore, in a folder linked to one", () => {
    const old = archived(webshop);
    const resolution = projectOfPaseo([old], paseoId("prj_main"));
    const entry = { kind: "archived", project: old, paseoProjectId: "prj_main" };
    expect(folderEntry(resolution, 0, true)).toEqual(entry);
    // Items the session holds are in other projects, and the dialog lists them anyway.
    expect(folderEntry(resolution, 2, true)).toEqual(entry);
  });

  it("reads as what it leads to", () => {
    const linked = folderEntry(projectOfPaseo([webshop], paseoId("prj_main")), 0, true);
    const unlinked = folderEntry(projectOfPaseo([webshop], paseoId("prj_other")), 0, true);
    const old = folderEntry(projectOfPaseo([archived(webshop)], paseoId("prj_main")), 0, true);
    if (linked.kind === "hidden" || unlinked.kind === "hidden" || old.kind === "hidden") throw new Error("an entry is hidden");
    expect(entryFace(linked, 0)).toMatchObject({ icon: "ListTodo", label: "Tasks" });
    expect(entryFace(linked, 4)).toMatchObject({ icon: "ListTodo", label: "Tasks 4" });
    expect(entryFace({ kind: "session" }, 2)).toMatchObject({ icon: "ListTodo", label: "Tasks 2" });
    expect(entryFace(unlinked, 0)).toMatchObject({ icon: "Link", label: "Link board" });
    expect(entryFace(old, 0)).toMatchObject({ icon: "Archive", label: "webshop archived" });
    expect(entryFace(old, 0).title).toMatch(/webshop is archived.*[Rr]estore/);
  });

  it("offers no link before the board has arrived, when every folder looks like one without", () => {
    const unknown = projectOfPaseo([], paseoId("prj_main"));
    expect(folderEntry(unknown, 0, false)).toEqual({ kind: "hidden" });
    expect(folderEntry(unknown, 1, false)).toEqual({ kind: "session" });
  });

  it("is shown for a session with a widened access in any folder, also one without a project that holds no item", () => {
    expect(folderEntry(projectOfPaseo([webshop], null), 0, true, true)).toEqual({ kind: "session" });
    expect(folderEntry(projectOfPaseo([], paseoId("prj_main")), 0, false, true)).toEqual({ kind: "session" });
    // Where the folder has something to offer, the access does not replace it.
    expect(folderEntry(projectOfPaseo([webshop], paseoId("prj_main")), 0, true, true)).toEqual({ kind: "project", project: webshop });
    expect(folderEntry(projectOfPaseo([webshop], paseoId("prj_other")), 0, true, true)).toEqual({
      kind: "link",
      paseoProjectId: "prj_other",
    });
    expect(folderEntry(projectOfPaseo([archived(webshop)], paseoId("prj_main")), 0, true, true)).toMatchObject({ kind: "archived" });
  });

  it("marks the pill of a session with all, whatever it shows, and says how to change it", () => {
    const tasks = entryFace({ kind: "project", project: webshop }, 3);
    expect(accessFace(tasks, { all: false, added: [] }, webshop.id, [webshop])).toEqual(tasks);
    expect(accessFace(tasks, { all: true }, webshop.id, [webshop])).toEqual({
      icon: "ListTodo",
      label: "Tasks 3 · all",
      title: `${tasks.title}. This session's agent can work on every board. Change access here or with /pboard own`,
    });
    const working = { icon: "SquareCheckBig", label: "WEB-12 +1", title: "Working on WEB-12, WEB-14" };
    expect(accessFace(working, { all: true }, null, [])).toMatchObject({ icon: "SquareCheckBig", label: "WEB-12 +1 · all" });
    expect(accessFace(entryFace({ kind: "session" }, 0), { all: true }, null, []).label).toBe("Tasks · all");
  });

  it("marks the pill with the added projects' keys, two at most and then how many more, leaving out the own project", () => {
    const [beta, gamma, delta, epsilon] = ["beta", "gamma", "delta", "epsilon"].map((name) => project(name));
    if (!beta || !gamma || !delta || !epsilon) throw new Error("missing project");
    const projects = [webshop, beta, gamma, delta, archived(epsilon)];
    const tasks = entryFace({ kind: "project", project: webshop }, 3);
    const face = (added: Project[], own: Project | null = webshop) =>
      accessFace(tasks, { all: false, added: added.map((one) => one.id) }, own?.id ?? null, projects);
    expect(face([beta])).toMatchObject({ label: "Tasks 3 · +BET" });
    expect(face([beta, gamma])).toMatchObject({ label: "Tasks 3 · +BET GAM" });
    // Archived added projects stay in the access, so they count.
    expect(face([beta, gamma, delta, epsilon])).toEqual({
      icon: "ListTodo",
      label: "Tasks 3 · +BET GAM +2",
      title: `${tasks.title}. This session's agent also works on BET, GAM, DEL, EPS. Change access here or with /pboard`,
    });
    // The own project stored as added widens nothing: it is in the access anyway.
    expect(face([webshop])).toEqual(tasks);
    expect(face([webshop, beta])).toMatchObject({ label: "Tasks 3 · +BET" });
    // Without an own project, every added project counts.
    expect(face([webshop], null)).toMatchObject({ label: "Tasks 3 · +WEB" });
  });
});

describe("a new project's suggested key", () => {
  const projects = [{ ...project("webshop"), key: "WS", formerKeys: ["WEB"] }];

  it("comes from the name and avoids every key a project uses or used", () => {
    expect(suggestedKey("paseo-continuity", projects)).toBe("PC");
    expect(suggestedKey("Web site", projects)).toBe("WS2");
    expect(suggestedKey("website", projects)).toBe("WEB2");
    expect(suggestedKey("website", [])).toBe("WEB");
  });

  it("is none while there is no name", () => {
    expect(suggestedKey("", projects)).toBe("");
    expect(suggestedKey("   ", projects)).toBe("");
  });
});

describe("searching the projects list", () => {
  const webshop: Project = {
    ...project("Web shop"),
    key: "WS",
    formerKeys: ["SHOP"],
    links: [{ paseoProjectId: paseoId("prj_main"), name: "storefront", rootPath: "/work/store" }],
  };

  it("finds a project by name, key, former key and linked folder, ignoring case, with every word", () => {
    for (const query of ["", "  ", "web", "ws", "shop", "STOREFRONT", "/work/store", "web store"])
      expect(matchesProject(webshop, query)).toBe(true);
    for (const query of ["docs", "web docs"]) expect(matchesProject(webshop, query)).toBe(false);
  });
});
