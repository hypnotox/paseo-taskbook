import {
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  type ProjectResolution,
  projectOfPaseo,
  type TaskProjectId,
} from "../shared/projects";
import { suggestKey, takenKeys } from "../shared/tasks";

/** How a new item gets its project, which every item needs, where the place it is created from may name none. */
export type NewItemStart =
  | { kind: "ready"; projectId: TaskProjectId }
  /** The user picks one of these first. */
  | { kind: "pick"; projects: readonly Project[] }
  /** No project exists, so one must be created first. */
  | { kind: "none" };

/**
 * Where a new item starts: in the project the place names (`wanted`), in the only project there
 * is, else in one the user picks. A `wanted` that is no project counts as none.
 */
export function newItemStart(projects: readonly Project[], wanted: TaskProjectId | null): NewItemStart {
  const [first] = projects;
  if (!first) return { kind: "none" };
  if (wanted !== null && projects.some((project) => project.id === wanted)) return { kind: "ready", projectId: wanted };
  return projects.length === 1 ? { kind: "ready", projectId: first.id } : { kind: "pick", projects };
}

/** The project a place names, such as the board's `project` param; null when it names none, or one that does not exist. */
export function existingProject(projects: readonly Project[], wanted: TaskProjectId | null): Project | null {
  return projects.find((project) => project.id === wanted) ?? null;
}

/** Where a session's pill and the New workspace field lead for a folder. */
export type FolderEntry =
  /** The folder's project: its tasks. */
  | { kind: "project"; project: Project }
  /** A Paseo project without a link: link it to a project, or create one for it. */
  | { kind: "link"; paseoProjectId: PaseoProjectId }
  /** No Paseo project, so nothing to link, but the session holds items to show. */
  | { kind: "held" }
  | { kind: "hidden" };

/**
 * What the folder with this resolution offers. `held` is the number of unfinished items the
 * session holds; a place without a session, such as New workspace, passes 0. `loaded` is false
 * until the board has arrived: without the projects a missing link is not known, so none is offered.
 */
export function folderEntry(resolution: ProjectResolution, held: number, loaded: boolean): FolderEntry {
  const withoutProject: FolderEntry = held > 0 ? { kind: "held" } : { kind: "hidden" };
  switch (resolution.kind) {
    case "linked":
      return { kind: "project", project: resolution.project };
    case "unlinked":
      return loaded ? { kind: "link", paseoProjectId: resolution.paseoProjectId } : withoutProject;
    case "none":
      return withoutProject;
    default:
      // A new cause must get its own entry here.
      return resolution satisfies never;
  }
}

/** A row of the folder picker: a Paseo project that can be linked to the project the picker is for. */
export interface FolderRow {
  folder: PaseoProject;
  /** The other project the folder is linked to, which picking it takes the link from; null when it has no link. */
  linkedTo: Project | null;
}

/** The project that holds a folder's link now; null when linking the folder takes it from none. */
function holderOf(resolution: ProjectResolution): Project | null {
  switch (resolution.kind) {
    case "linked":
      return resolution.project;
    case "unlinked":
    case "none":
      return null;
    default:
      // A new cause must say here whether the picker names a project the link moves from.
      return resolution satisfies never;
  }
}

/**
 * The folders the picker offers for the project `target`: Paseo's projects in its order, without
 * those `target` is linked to already.
 */
export function folderRows(listed: readonly PaseoProject[], projects: readonly Project[], target: TaskProjectId): FolderRow[] {
  return listed.flatMap((folder) => {
    const linkedTo = holderOf(projectOfPaseo(projects, folder.id));
    return linkedTo?.id === target ? [] : [{ folder, linkedTo }];
  });
}

/** One of a project's links as the projects list shows it. */
export interface LinkRow {
  paseoProjectId: PaseoProjectId;
  /** The folder's last-known name and root path; null where Paseo's list was never read with the link in place. */
  name: string | null;
  rootPath: string | null;
  /** Paseo no longer lists the folder, so the link leads nowhere and can only be removed. */
  dangling: boolean;
}

/** A project's links against Paseo's projects. `listed` is null while that list is not known, and then no link counts as dangling. */
export function linkRows(project: Project, listed: readonly PaseoProject[] | null): LinkRow[] {
  const known = listed === null ? null : new Set(listed.map((folder) => folder.id));
  return project.links.map((link) => ({ ...link, dangling: known !== null && !known.has(link.paseoProjectId) }));
}

/** The key the new-project form suggests for a typed name, which no project uses or used; empty while there is no name. */
export function suggestedKey(name: string, projects: readonly Project[]): string {
  return name.trim() ? suggestKey(name, takenKeys(projects, null)) : "";
}

/** True when every whitespace-separated term occurs in the project's name, its keys or a linked folder's name or root path, ignoring case. */
export function matchesProject(project: Project, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const folders = project.links.flatMap((link) => [link.name ?? "", link.rootPath ?? ""]);
  const text = [project.name, project.key, ...project.formerKeys, ...folders].join("\n").toLowerCase();
  return terms.every((term) => text.includes(term));
}
