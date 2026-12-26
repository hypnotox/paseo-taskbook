import { z } from "zod";

/**
 * A task project's id, minted by the taskbook (`tp_…`). Branded apart from `PaseoProjectId`, so
 * the compiler refuses one where the other is expected: a task project is never a Paseo project.
 * The brand also applies to what a schema takes in, so an RPC's input needs a parsed id too.
 */
export const taskProjectIdSchema = z.string().min(1).brand<"TaskProjectId", "inout">();
export type TaskProjectId = z.infer<typeof taskProjectIdSchema>;

/** A Paseo project's id (`prj_…`), as Paseo's project list and workspaces name it. */
export const paseoProjectIdSchema = z.string().min(1).brand<"PaseoProjectId", "inout">();
export type PaseoProjectId = z.infer<typeof paseoProjectIdSchema>;

/** An id Paseo's SDK gave as a plain string; null for none. */
export const paseoProjectIdOf = (id: string | null | undefined): PaseoProjectId | null => (id ? paseoProjectIdSchema.parse(id) : null);

/** A project as Paseo lists it: one checkout or folder. */
export const paseoProjectSchema = z.object({ id: paseoProjectIdSchema, name: z.string(), rootPath: z.string() });
export type PaseoProject = z.infer<typeof paseoProjectSchema>;

/**
 * A Paseo project linked to a task project. Name and root path are the last Paseo's list gave, so
 * a link to a Paseo project that Paseo no longer lists can still be recognized; null until the
 * list was first read with the link in place.
 */
const projectLinkSchema = z.object({
  /** Explicit creation target for this folder. Absent for the implicit project board. */
  isDefault: z.literal(true).optional(),
  paseoProjectId: paseoProjectIdSchema,
  name: z.string().nullable(),
  rootPath: z.string().nullable(),
});

/**
 * A session's access from `/pboard`, or a project's default access: every project that is not
 * archived (`all`), or its own project plus the projects in `added`, by id. The own project is not
 * stored here: for a session it is the session's folder's project, resolved when it is needed. An
 * added project stays while it is archived and covers nothing until it is restored.
 */
export const sessionAccessSchema = z.discriminatedUnion("all", [
  z.object({ all: z.literal(true) }),
  z.object({ all: z.literal(false), added: z.array(taskProjectIdSchema) }),
]);
export type SessionAccess = z.infer<typeof sessionAccessSchema>;

/** The access of a session or project that reaches its own project only. */
export const OWN_ONLY: SessionAccess = { all: false, added: [] };

/**
 * A session's stored access setting: `"default"` follows its own project's `defaultAccess` live;
 * otherwise an explicit `SessionAccess` override (`own`, `all`, or `selected`). Kept distinct from
 * `SessionAccess` so callers must resolve it through `effectiveAccess` before checking reach.
 */
export type StoredSessionAccess = "default" | SessionAccess;

/**
 * A task project: the taskbook's own, created by the user. Its board is its items, keyed
 * `<key>-<number>`. A project board has one folder. Meta boards may share any number of folders.
 */
export const boardKindSchema = z.enum(["project", "meta"]);
export const projectSchema = z.object({
  kind: boardKindSchema,
  id: taskProjectIdSchema,
  /** Unique among projects without regard to case; never `all`, `own` or `current`. */
  name: z.string(),
  key: z.string(),
  /** Keys the project had before a rename; reserved, and they still find its items. */
  formerKeys: z.array(z.string()),
  /** The next task or epic number. */
  next: z.number().int().positive(),
  /** The next note number. */
  nextNote: z.number().int().positive(),
  /** In the order they were linked. */
  links: z.array(projectLinkSchema),
  /**
   * Extra access for sessions in directly associated folders whose access is `"default"`.
   * Directed and non-transitive; archived targets stay here until restored or removed.
   */
  defaultAccess: sessionAccessSchema,
  /**
   * When the user archived the project; null for one on the board. An archived project's items are
   * shown nowhere and cannot change until it is restored; each keeps its own archive state.
   */
  archivedAt: z.string().nullable(),
});
export type Project = z.infer<typeof projectSchema>;

/** The projects that are not archived: the ones items can be listed from, created in and moved to. */
export const activeProjects = (projects: readonly Project[]): Project[] => projects.filter((project) => project.archivedAt === null);

/** Words the agents' tools read as a `project` argument, so no project may be named one. */
const RESERVED_NAMES: readonly string[] = ["all", "own", "current"];

/** Names compare without regard to case. */
export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const isReservedName = (name: string) => RESERVED_NAMES.some((reserved) => sameName(reserved, name));

/**
 * Why `name` cannot be a project's name; null when it can. `others` are the names of every other
 * project.
 */
export function nameProblem(name: string, others: readonly string[]): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "A project needs a name.";
  if (isReservedName(trimmed)) return `A project cannot be named "${trimmed}": ${RESERVED_NAMES.join(", ")} are reserved.`;
  if (others.some((other) => sameName(other, trimmed))) return `Another project is already named "${trimmed}".`;
  return null;
}

/**
 * Whether a folder has a task project, and why not. A discriminated union so each cause can be
 * worded on its own.
 */
export type ProjectResolution =
  | { kind: "linked"; project: Project }
  /** The folder has no project board. It can still belong to meta boards. */
  | { kind: "unlinked"; paseoProjectId: PaseoProjectId }
  /** The folder's Paseo project is linked to a project the user archived, which is out of reach until restored. */
  | { kind: "archived"; project: Project; paseoProjectId: PaseoProjectId }
  /** The folder is in no Paseo project. */
  | { kind: "none" };

/**
 * The task project a Paseo project is linked to: the one rule the daemon and the apps share.
 * `paseoProjectId` is null for a folder in no Paseo project.
 */
export function projectOfPaseo(projects: readonly Project[], paseoProjectId: PaseoProjectId | null): ProjectResolution {
  if (paseoProjectId === null) return { kind: "none" };
  const project = projects.find(
    (candidate) => candidate.kind === "project" && candidate.links.some((link) => link.paseoProjectId === paseoProjectId),
  );
  if (!project) return { kind: "unlinked", paseoProjectId };
  return project.archivedAt === null ? { kind: "linked", project } : { kind: "archived", project, paseoProjectId };
}

/** Whether an access reaches beyond the own project. */
export const isWidened = (access: SessionAccess): boolean => access.all || access.added.length > 0;

/** A linked resolution always names a single-folder project board. */
function folderOf(own: ProjectResolution): PaseoProjectId | undefined {
  if (own.kind === "none") return undefined;
  return own.kind === "linked" ? own.project.links[0]?.paseoProjectId : own.paseoProjectId;
}

/** Preferred destination only. Callers still check the session's access. */
export function defaultBoard(projects: readonly Project[], own: ProjectResolution): Project | null {
  const folder = folderOf(own);
  const preferred = projects.find(
    (board) => board.archivedAt === null && board.links.some((link) => link.paseoProjectId === folder && link.isDefault),
  );
  return preferred ?? (own.kind === "linked" ? own.project : null);
}

/** An inaccessible preference needs an explicit destination. */
export function reachableDefault(access: SessionAccess, own: ProjectResolution, projects: readonly Project[]): Project | null {
  const preferred = defaultBoard(projects, own);
  return preferred && accessCovers(access, own, preferred) ? preferred : null;
}

/** Ownership rule shared by the editor and store. Archiving doesn't break associations. */
export function canParent(projects: readonly Project[], epicBoardId: TaskProjectId, taskBoardId: TaskProjectId): boolean {
  if (epicBoardId === taskBoardId) return true;
  const parent = projects.find((board) => board.id === epicBoardId);
  const child = projects.find((board) => board.id === taskBoardId);
  return (
    parent?.kind === "meta" &&
    child?.kind === "project" &&
    parent.links.some((link) => link.paseoProjectId === child.links[0]?.paseoProjectId)
  );
}

/** Default sessions get each direct board and its explicit grants. Never traverse grants or other folders. */
export function effectiveAccess(stored: StoredSessionAccess, own: ProjectResolution, projects: readonly Project[]): SessionAccess {
  if (stored !== "default") return stored;
  const folder = folderOf(own);
  const home = own.kind === "linked" ? own.project : null;
  const active = activeProjects(projects);
  const targets = new Set<TaskProjectId>();
  const direct = active.filter((board) => board.kind === "meta" && board.links.some((link) => link.paseoProjectId === folder));
  for (const board of home ? [home, ...direct] : direct) {
    if (board.defaultAccess.all) return board.defaultAccess;
    targets.add(board.id);
    for (const id of board.defaultAccess.added) targets.add(id);
  }
  const available = new Set(active.map((board) => board.id));
  return { all: false, added: [...targets].filter((id) => id !== home?.id && available.has(id)) };
}

/**
 * Whether a session with this access and this own project covers `project`: never an archived
 * project; with `all` every other; else its own project and the added ones.
 */
export function accessCovers(access: SessionAccess, own: ProjectResolution, project: Project): boolean {
  if (project.archivedAt !== null) return false;
  if (access.all) return true;
  return (own.kind === "linked" && own.project.id === project.id) || access.added.includes(project.id);
}

/** `webshop (WEB)`: a project by the two things a `project` argument can name it with. */
export const projectText = (project: Pick<Project, "name" | "key">) => `${project.name} (${project.key})`;

/** `a`, `a and b`, `a, b and c`. */
const listText = (items: readonly string[]) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * What a session's access covers, as agents are told it in the guidance, the refusals and the
 * notices: `every project`; `this session's project alpha (ALP) only`; that and `the projects its
 * access adds, beta (BET) and gamma (GAM, archived, …)`; `only the added project beta (BET)` without
 * an own project, so that a refusal does not explain the access by itself; `no project`. `own` is
 * the session's own project as resolved now, null when Paseo could not say, which leaves it
 * unnamed. The own project is never listed as added, though the access can store it so. Who added
 * a project, the user or a handoff, is not said.
 */
export function accessReach(own: ProjectResolution | null, access: SessionAccess, projects: readonly Project[]): string {
  if (access.all) return "every project";
  const ownProject = own?.kind === "linked" ? own.project : null;
  const added = access.added
    .filter((id) => id !== ownProject?.id)
    .flatMap((id) => projects.find((project) => project.id === id) ?? [])
    .map((project) =>
      project.archivedAt === null ? projectText(project) : `${project.name} (${project.key}, archived, so out of reach until restored)`,
    );
  const noun = added.length === 1 ? "project" : "projects";
  const base = own === null ? "this session's project" : ownProject ? `this session's project ${projectText(ownProject)}` : null;
  if (base === null) return added.length === 0 ? "no project" : `only the added ${noun} ${listText(added)}`;
  return added.length === 0 ? `${base} only` : `${base} and the ${noun} its access adds, ${listText(added)}`;
}

/**
 * Where a session that holds items is, as Paseo told it before a change: `gone` when Paseo no longer
 * knows the session, else the Paseo project its folder is in (null for a folder in none). The store
 * maps the Paseo project through the links as they are in its own transaction, so a link the same
 * change makes or removes counts.
 */
export type HolderPlace = { kind: "gone" } | { kind: "folder"; paseoProjectId: PaseoProjectId | null };
