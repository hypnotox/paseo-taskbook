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
  paseoProjectId: paseoProjectIdSchema,
  name: z.string().nullable(),
  rootPath: z.string().nullable(),
});

/**
 * A task project: the taskbook's own, created by the user. Its board is its items, keyed
 * `<key>-<number>`. Any number of Paseo projects link to it; a Paseo project links to at most one.
 */
export const projectSchema = z.object({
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
  /** The folder is in a Paseo project that no task project links to. */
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
  const project = projects.find((candidate) => candidate.links.some((link) => link.paseoProjectId === paseoProjectId));
  if (!project) return { kind: "unlinked", paseoProjectId };
  return project.archivedAt === null ? { kind: "linked", project } : { kind: "archived", project, paseoProjectId };
}
