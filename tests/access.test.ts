import { describe, expect, it } from "vitest";
import {
  accessChoice,
  accessOfChoice,
  accessRequest,
  accessUntoldText,
  addableProjects,
  addedProjects,
  assignBlock,
  doneText,
  effectiveAccessIn,
  isWidened,
  listedProjects,
  projectDefaultSummary,
  requestAfterRemove,
  requestOfSessionChoice,
  sessionAccessChoice,
  showDefaultChoice,
  storedAccessIn,
  untoldText,
  withAdded,
  withoutAdded,
} from "../client/access.ts";
import {
  effectiveAccess,
  OWN_ONLY,
  type Project,
  type ProjectResolution,
  paseoProjectIdSchema,
  projectOfPaseo,
  reachableDefault,
  type SessionAccess,
  taskProjectIdSchema,
} from "../shared/projects.ts";

/*
 * The app's decisions about a session's access and a project's default access (`client/access.ts`):
 * the Tasks dialog's Access row, what the dialog lists and where it creates, which assign buttons
 * are off, and what a change that released items says.
 */

const project = (name: string, archivedAt: string | null = null, defaultAccess: SessionAccess = OWN_ONLY): Project => ({
  id: taskProjectIdSchema.parse(`tp_${name}`),
  kind: "project",
  name,
  key: name.slice(0, 3).toUpperCase(),
  formerKeys: [],
  next: 1,
  nextNote: 1,
  links: [{ paseoProjectId: paseoProjectIdSchema.parse(name), name, rootPath: null }],
  defaultAccess,
  archivedAt,
});

const alpha = project("alpha");
const beta = project("beta");
const gamma = project("gamma");
const old = project("old", "2026-12-01T00:00:00.000Z");
const projects = [alpha, beta, gamma, old];
const linked = (project: Project): ProjectResolution => ({ kind: "linked", project });
const none = { kind: "none" } as const;
const meta: Project = { ...project("meta"), kind: "meta", links: alpha.links.map((link) => ({ ...link, isDefault: true })) };
const added = (...shown: Project[]): SessionAccess => ({ all: false, added: shown.map((one) => one.id) });

describe("whether a session's access is widened", () => {
  it("is all, or a project added besides the own one", () => {
    expect(isWidened({ all: true }, alpha.id)).toBe(true);
    expect(isWidened(OWN_ONLY, alpha.id)).toBe(false);
    expect(isWidened(added(beta), alpha.id)).toBe(true);
    // The upgrade and handoffs can store the own project as added; it widens nothing.
    expect(isWidened(added(alpha), alpha.id)).toBe(false);
    expect(isWidened(added(alpha, beta), alpha.id)).toBe(true);
    // Without an own project, any added project widens it.
    expect(isWidened(added(alpha), null)).toBe(true);
  });

  it("is read from the pushed board, resolving default sessions through their own project's defaultAccess", () => {
    const alphaWithBeta = project("alpha", null, added(beta, old));
    const alphaWithAll = project("alpha", null, { all: true });
    expect(storedAccessIn({ a1: { all: true }, a2: OWN_ONLY }, "a1")).toEqual({ all: true });
    expect(storedAccessIn({ a1: { all: true }, a2: OWN_ONLY }, "a2")).toEqual(OWN_ONLY);
    expect(storedAccessIn({ a1: { all: true } }, "a3")).toBe("default");
    // Unoverridden session gets its own project's active default targets (archived targets omitted).
    expect(effectiveAccessIn({}, "a3", linked(alphaWithBeta), [alphaWithBeta, beta, gamma, old])).toEqual(added(beta));
    expect(effectiveAccessIn({}, "a3", linked(alphaWithAll), [alphaWithAll, beta, gamma])).toEqual({ all: true });
    // Explicit OWN_ONLY override suppresses the project's default access.
    expect(effectiveAccessIn({ a2: OWN_ONLY }, "a2", linked(alphaWithBeta), [alphaWithBeta, beta, gamma, old])).toEqual(OWN_ONLY);
    // Without an own project, "default" resolves to OWN_ONLY.
    expect(effectiveAccess("default", { kind: "none" }, [alphaWithBeta, beta])).toEqual(OWN_ONLY);
  });
});

describe("the Access row", () => {
  it("shows the choice the access is, and Selected while a project is being picked", () => {
    expect(accessChoice(OWN_ONLY, alpha.id, false)).toBe("own");
    expect(accessChoice({ all: true }, alpha.id, false)).toBe("all");
    expect(accessChoice(added(beta), alpha.id, false)).toBe("selected");
    expect(accessChoice(added(alpha), alpha.id, false)).toBe("own");
    expect(accessChoice(OWN_ONLY, alpha.id, true)).toBe("selected");
    expect(accessChoice({ all: true }, alpha.id, true)).toBe("selected");
  });

  it("distinguishes folder defaults from explicit access, including folders with meta boards only", () => {
    expect(showDefaultChoice("default", alpha.id, OWN_ONLY)).toBe(false);
    expect(showDefaultChoice({ all: true }, alpha.id, OWN_ONLY)).toBe(false);
    expect(showDefaultChoice(added(beta), alpha.id, OWN_ONLY)).toBe(false);
    expect(showDefaultChoice(OWN_ONLY, alpha.id, OWN_ONLY)).toBe(true);
    for (const stored of ["default", OWN_ONLY, { all: true }] as const) {
      expect(showDefaultChoice(stored, alpha.id, added(beta))).toBe(true);
      expect(showDefaultChoice(stored, null, added(meta))).toBe(true);
    }
    expect(showDefaultChoice("default", null, OWN_ONLY)).toBe(false);
    expect(showDefaultChoice(OWN_ONLY, null, OWN_ONLY)).toBe(false);

    expect(sessionAccessChoice("default", alpha.id, false, false)).toBe("own");
    expect(sessionAccessChoice("default", alpha.id, true, false)).toBe("default");
    expect(sessionAccessChoice(OWN_ONLY, alpha.id, true, false)).toBe("own");
    expect(sessionAccessChoice("default", null, true, true)).toBe("selected");
  });

  it("maps choices and last-chip removal according to whether the Folder default chip is shown", () => {
    expect(requestOfSessionChoice("default", true)).toBe("default");
    expect(requestOfSessionChoice("own", true)).toBe("own");
    // In 3-chip mode, Own project returns to "default" so the session keeps following future project defaults.
    expect(requestOfSessionChoice("own", false)).toBe("default");
    expect(requestOfSessionChoice("all", false)).toBe("all");
    expect(requestOfSessionChoice("selected", true)).toBeNull();
    // Removing the last chip stays "own" in 4-chip mode (never widens back to default) and returns to "default" in 3-chip mode.
    expect(requestAfterRemove(added(beta), beta.id, alpha.id, true)).toBe("own");
    expect(requestAfterRemove(added(beta), beta.id, alpha.id, false)).toBe("default");
    expect(requestAfterRemove(added(beta, gamma), beta.id, alpha.id, true)).toEqual({ projectIds: [gamma.id] });
  });

  it("summarizes a project's configured default access, noting archived targets", () => {
    expect(projectDefaultSummary(alpha, projects)).toBeNull();
    expect(projectDefaultSummary(project("alpha", null, { all: true }), projects)).toBe("every board");
    expect(projectDefaultSummary(project("alpha", null, added(beta, old)), projects)).toBe("beta (BET), old (OLD, archived)");
  });

  it("sets own and all at once, and Selected only once a project is picked", () => {
    expect(accessOfChoice("own")).toEqual(OWN_ONLY);
    expect(accessOfChoice("all")).toEqual({ all: true });
    expect(accessOfChoice("selected")).toBeNull();
  });

  it("shows the projects added besides the own one as chips, archived ones too, in the order added", () => {
    expect(addedProjects(added(old, alpha, beta), alpha.id, projects)).toEqual([old, beta]);
    expect(addedProjects({ all: true }, alpha.id, projects)).toEqual([]);
  });

  it("offers to add a project that is not archived, not added and not the own one", () => {
    expect(addableProjects(added(beta), alpha.id, projects)).toEqual([gamma]);
    expect(addableProjects(OWN_ONLY, null, projects)).toEqual([alpha, beta, gamma]);
    expect(addableProjects({ all: true }, alpha.id, projects)).toEqual([beta, gamma]);
  });

  it("adds a project, from all that project alone, and a project once", () => {
    expect(withAdded(OWN_ONLY, beta.id)).toEqual(added(beta));
    expect(withAdded(added(beta), gamma.id)).toEqual(added(beta, gamma));
    expect(withAdded(added(beta), beta.id)).toEqual(added(beta));
    expect(withAdded({ all: true }, beta.id)).toEqual(added(beta));
  });

  it("removes a chip, keeping archived ones, and returns to the own project after the last", () => {
    expect(withoutAdded(added(beta, old), beta.id, alpha.id)).toEqual(added(old));
    expect(withoutAdded(added(beta), beta.id, alpha.id)).toEqual(OWN_ONLY);
    // The own project stored as added is no chip, so it does not keep the access Selected.
    expect(withoutAdded(added(alpha, beta), beta.id, alpha.id)).toEqual(OWN_ONLY);
  });

  it("asks the daemon for exactly the access it shows", () => {
    expect(accessRequest("default")).toBe("default");
    expect(accessRequest(OWN_ONLY)).toBe("own");
    expect(accessRequest({ all: true })).toBe("all");
    expect(accessRequest(added(beta, old))).toEqual({ projectIds: [beta.id, old.id] });
  });
});

describe("the session's dialog", () => {
  it("lists the own project's open items, then those of the added projects that are not archived", () => {
    expect(listedProjects(added(beta, old, alpha), linked(alpha), projects)).toEqual([alpha, beta]);
    expect(listedProjects(OWN_ONLY, linked(alpha), projects)).toEqual([alpha]);
    expect(listedProjects({ all: true }, linked(beta), projects)).toEqual([beta, alpha, gamma]);
    expect(listedProjects({ all: true }, none, projects)).toEqual([alpha, beta, gamma]);
    expect(listedProjects(added(gamma, beta), none, projects)).toEqual([gamma, beta]);
    expect(listedProjects(OWN_ONLY, none, projects)).toEqual([]);
  });

  it("uses a reachable creation default and never chooses the first added board", () => {
    const own = linked(alpha);
    expect(reachableDefault(added(beta), own, projects)).toBe(alpha);
    expect(reachableDefault(added(old, gamma, beta), none, projects)).toBeNull();
    expect(reachableDefault({ all: true }, none, projects)).toBeNull();
    expect(reachableDefault(added(meta), own, [...projects, meta])).toBe(meta);
    expect(reachableDefault(OWN_ONLY, own, [...projects, meta])).toBeNull();
  });

  it("resolves meta access, default creation and assignment without a project board", () => {
    const boards = [beta, meta];
    const own = projectOfPaseo(boards, paseoProjectIdSchema.parse("alpha"));
    const access = effectiveAccessIn({}, "a3", own, boards);
    expect(listedProjects(access, own, boards)).toEqual([meta]);
    expect(reachableDefault(access, own, boards)).toBe(meta);
    expect(assignBlock({ projectId: meta.id }, access, own, boards)).toBeNull();
    expect(effectiveAccessIn({ a3: OWN_ONLY }, "a3", own, boards)).toEqual(OWN_ONLY);
  });

  it("turns off assigning an item outside the session's access and names the project it lacks", () => {
    const inBeta = { projectId: beta.id };
    expect(assignBlock(inBeta, OWN_ONLY, linked(alpha), projects)).toBe(
      "This session's access lacks beta (BET); add it under Access to assign this item here.",
    );
    expect(assignBlock({ projectId: alpha.id }, OWN_ONLY, linked(alpha), projects)).toBeNull();
    expect(assignBlock(inBeta, added(beta), linked(alpha), projects)).toBeNull();
    expect(assignBlock(inBeta, { all: true }, none, projects)).toBeNull();
    // A folder without a project covers nothing of its own.
    expect(assignBlock({ projectId: alpha.id }, OWN_ONLY, none, projects)).toMatch(/lacks alpha \(ALP\)/);
  });
});

describe("what a change that released items says", () => {
  const item = { key: "BET-2", title: "fix", assignee: { agentId: "a1", title: "first" } };

  it("names the released items after what it did", () => {
    expect(doneText("Unlinked /work/alpha", [])).toBe("Unlinked /work/alpha");
    expect(doneText("Unlinked /work/alpha", [item, { ...item, key: "GAM-1" }])).toBe("Unlinked /work/alpha; released BET-2, GAM-1");
  });

  it("names the sessions whose agents were not told, and nothing when all were", () => {
    expect(untoldText([])).toBeNull();
    expect(untoldText(["first"])).toBe("The change stands, but telling “first” what it lost failed.");
    expect(untoldText(["first", "second"])).toBe("The change stands, but telling “first”, “second” what they lost failed.");
  });

  it("says what an access set without telling the agent reaches, and how to try again", () => {
    const reach = "this session's project alpha (ALP) and the project its access adds, beta (BET)";
    expect(accessUntoldText(reach, ["GAM-1"], "offline", "Set it again.")).toBe(
      `This session's agent now reaches ${reach}; it no longer holds GAM-1, but telling it failed (offline). Set it again.`,
    );
    expect(accessUntoldText("every project", [], "offline", "Set it again.")).toBe(
      "This session's agent now reaches every project, but telling it failed (offline). Set it again.",
    );
  });
});
