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
  newItemProject,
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
import { effectiveAccess, OWN_ONLY, type Project, type SessionAccess, taskProjectIdSchema } from "../shared/projects.ts";

/*
 * The app's decisions about a session's access and a project's default access (`client/access.ts`):
 * the Tasks dialog's Access row, what the dialog lists and where it creates, which assign buttons
 * are off, and what a change that released items says.
 */

const project = (name: string, archivedAt: string | null = null, defaultAccess: SessionAccess = OWN_ONLY): Project => ({
  id: taskProjectIdSchema.parse(`tp_${name}`),
  name,
  key: name.slice(0, 3).toUpperCase(),
  formerKeys: [],
  next: 1,
  nextNote: 1,
  links: [],
  defaultAccess,
  archivedAt,
});

const alpha = project("alpha");
const beta = project("beta");
const gamma = project("gamma");
const old = project("old", "2026-12-01T00:00:00.000Z");
const projects = [alpha, beta, gamma, old];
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
    expect(effectiveAccessIn({}, "a3", alphaWithBeta.id, [alphaWithBeta, beta, gamma, old])).toEqual(added(beta));
    expect(effectiveAccessIn({}, "a3", alphaWithAll.id, [alphaWithAll, beta, gamma])).toEqual({ all: true });
    // Explicit OWN_ONLY override suppresses the project's default access.
    expect(effectiveAccessIn({ a2: OWN_ONLY }, "a2", alphaWithBeta.id, [alphaWithBeta, beta, gamma, old])).toEqual(OWN_ONLY);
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

  it("shows the Project default chip only when the own project has a widened default or the session is pinned to own-only", () => {
    const widenedAlpha = project("alpha", null, added(beta));
    expect(showDefaultChoice("default", alpha)).toBe(false);
    expect(showDefaultChoice({ all: true }, alpha)).toBe(false);
    expect(showDefaultChoice(added(beta), alpha)).toBe(false);
    // An explicit OWN_ONLY override on a plain project still exposes Project default so it can be unpinned.
    expect(showDefaultChoice(OWN_ONLY, alpha)).toBe(true);
    // A project with widened default always shows Project default.
    expect(showDefaultChoice("default", widenedAlpha)).toBe(true);
    expect(showDefaultChoice(OWN_ONLY, widenedAlpha)).toBe(true);
    expect(showDefaultChoice({ all: true }, widenedAlpha)).toBe(true);
    // Without an own project there is no Project default chip.
    expect(showDefaultChoice("default", null)).toBe(false);
    expect(showDefaultChoice(OWN_ONLY, null)).toBe(false);

    expect(sessionAccessChoice("default", alpha, false)).toBe("own");
    expect(sessionAccessChoice("default", widenedAlpha, false)).toBe("default");
    expect(sessionAccessChoice(OWN_ONLY, widenedAlpha, false)).toBe("own");
    expect(sessionAccessChoice("default", widenedAlpha, true)).toBe("selected");
  });

  it("maps choices and last-chip removal according to whether the Project default chip is shown", () => {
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
    expect(projectDefaultSummary(project("alpha", null, { all: true }), projects)).toBe("every project");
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
    expect(listedProjects(added(beta, old, alpha), alpha, projects)).toEqual([alpha, beta]);
    expect(listedProjects(OWN_ONLY, alpha, projects)).toEqual([alpha]);
    // With all, the own project's, as without added projects.
    expect(listedProjects({ all: true }, alpha, projects)).toEqual([alpha]);
    expect(listedProjects(added(gamma, beta), null, projects)).toEqual([gamma, beta]);
    expect(listedProjects(OWN_ONLY, null, projects)).toEqual([]);
  });

  it("creates in the own project, else in the first added project", () => {
    expect(newItemProject(added(beta), alpha, projects)).toBe(alpha);
    expect(newItemProject(added(old, gamma, beta), null, projects)).toBe(gamma);
    expect(newItemProject({ all: true }, null, projects)).toBeNull();
  });

  it("turns off assigning an item outside the session's access and names the project it lacks", () => {
    const inBeta = { projectId: beta.id };
    expect(assignBlock(inBeta, OWN_ONLY, alpha.id, projects)).toBe(
      "This session's access lacks beta (BET); add it under Access to assign this item here.",
    );
    expect(assignBlock({ projectId: alpha.id }, OWN_ONLY, alpha.id, projects)).toBeNull();
    expect(assignBlock(inBeta, added(beta), alpha.id, projects)).toBeNull();
    expect(assignBlock(inBeta, { all: true }, null, projects)).toBeNull();
    // A folder without a project covers nothing of its own.
    expect(assignBlock({ projectId: alpha.id }, OWN_ONLY, null, projects)).toMatch(/lacks alpha \(ALP\)/);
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
