import {
  activeProjects,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  type ProjectResolution,
  projectOfPaseo,
  type SessionAccess,
  type TaskProjectId,
} from "../shared/projects";
import { type ArchivedProjectCounts, suggestKey, takenKeys } from "../shared/tasks";
import { addedBeyondOwn } from "./access";

/** How a new item gets its project, which every item needs, where the place it is created from may name none. */
export type NewItemStart =
  | { kind: "ready"; projectId: TaskProjectId }
  /** The user picks one of these first. */
  | { kind: "pick"; projects: readonly Project[] }
  /** No project exists, so one must be created first. */
  | { kind: "none" };

/**
 * Where a new item starts: in the project the place names (`wanted`), in the only project there
 * is, else in one the user picks. Archived projects take no items, so they do not count: a
 * `wanted` that is archived or no project counts as none.
 */
export function newItemStart(projects: readonly Project[], wanted: TaskProjectId | null): NewItemStart {
  const open = activeProjects(projects);
  const [first] = open;
  if (!first) return { kind: "none" };
  if (wanted !== null && open.some((project) => project.id === wanted)) return { kind: "ready", projectId: wanted };
  return open.length === 1 ? { kind: "ready", projectId: first.id } : { kind: "pick", projects: open };
}

/**
 * The project a place names, such as the board's `project` param; null when it names none, one
 * that does not exist, or an archived one, whose items are shown nowhere.
 */
export function existingProject(projects: readonly Project[], wanted: TaskProjectId | null): Project | null {
  return activeProjects(projects).find((project) => project.id === wanted) ?? null;
}

/** Where a session's pill and the New workspace field lead for a folder. */
export type FolderEntry =
  /** The folder's project: its tasks. */
  | { kind: "project"; project: Project }
  /** A Paseo project without a link: link it to a project, or create one for it. */
  | { kind: "link"; paseoProjectId: PaseoProjectId }
  /** A Paseo project linked to an archived project: restore that one, or link the folder to another. */
  | { kind: "archived"; project: Project; paseoProjectId: PaseoProjectId }
  /** No Paseo project, so nothing to link, but the session has something of its own to show: items it holds, or a widened access. */
  | { kind: "session" }
  | { kind: "hidden" };

/**
 * What the folder with this resolution offers. `held` is the number of unfinished items the
 * session holds; a place without a session, such as New workspace, passes 0. `loaded` is false
 * until the board has arrived: without the projects a missing link is not known, so none is offered.
 * `widened` is whether the session's access is `all` or has added projects, which its pill shows in
 * any folder.
 */
export function folderEntry(resolution: ProjectResolution, held: number, loaded: boolean, widened = false): FolderEntry {
  const withoutProject: FolderEntry = held > 0 || widened ? { kind: "session" } : { kind: "hidden" };
  switch (resolution.kind) {
    case "linked":
      return { kind: "project", project: resolution.project };
    case "unlinked":
      return loaded ? { kind: "link", paseoProjectId: resolution.paseoProjectId } : withoutProject;
    case "archived":
      return { kind: "archived", project: resolution.project, paseoProjectId: resolution.paseoProjectId };
    case "none":
      return withoutProject;
    default:
      // A new cause must get its own entry here.
      return resolution satisfies never;
  }
}

/** How an entry reads on the pill and on the New workspace field. */
export interface EntryFace {
  icon: string;
  label: string;
  /** The longer line shown on hover. */
  title: string;
}

/**
 * The face of a folder's entry while the session works on no item of its own. `openTasks` is the
 * number of open tasks in the folder's project.
 */
export function entryFace(entry: Exclude<FolderEntry, { kind: "hidden" }>, openTasks: number): EntryFace {
  switch (entry.kind) {
    case "project":
      return { icon: "ListTodo", label: openTasks > 0 ? `Tasks ${openTasks}` : "Tasks", title: "Add or edit this project's tasks" };
    case "session":
      return { icon: "ListTodo", label: "Tasks", title: "This folder has no task project; see what this session works on" };
    case "link":
      return { icon: "Link", label: "Link project", title: "Link this folder to a task project" };
    case "archived":
      return {
        icon: "Archive",
        label: `${entry.project.name} archived`,
        title: `This folder's task project ${entry.project.name} is archived: restore it, or link the folder to another project`,
      };
    default:
      // A new entry must say here how it reads.
      return entry satisfies never;
  }
}

/** How many added projects' keys the pill names before it counts the rest. */
const PILL_KEYS = 2;

/**
 * A session's pill while its access reaches beyond its own project: what it showed anyway, marked
 * with `all` or with the keys of the projects added besides its own (`+BET GAM`, then `+2` for the
 * rest), and how to change it. Archived added projects count, as they stay in the access. Without
 * either the face stays as it is.
 */
export function accessFace(
  face: EntryFace,
  access: SessionAccess,
  ownProjectId: TaskProjectId | null,
  projects: readonly Project[],
): EntryFace {
  if (access.all) {
    return {
      ...face,
      label: `${face.label} · all`,
      title: `${face.title}. This session's agent can work on every project; change that under Access in this dialog, or with /pboard own`,
    };
  }
  const keys = addedBeyondOwn(access, ownProjectId).flatMap((id) => projects.find((project) => project.id === id)?.key ?? []);
  if (keys.length === 0) return face;
  const rest = keys.length - PILL_KEYS;
  return {
    ...face,
    label: `${face.label} · +${keys.slice(0, PILL_KEYS).join(" ")}${rest > 0 ? ` +${rest}` : ""}`,
    title: `${face.title}. This session's agent also works on ${keys.join(", ")}; change that under Access in this dialog, or with /pboard`,
  };
}

/** A row of the folder picker: a Paseo project that can be linked to the project the picker is for. */
export interface FolderRow {
  folder: PaseoProject;
  /** The other project the folder is linked to, archived or not, which picking it takes the link from; null when it has no link. */
  linkedTo: Project | null;
}

/** What the picker says under a folder that picking would move; null for a folder without a link. */
export function moveNote({ linkedTo }: FolderRow): string | null {
  if (!linkedTo) return null;
  const holder = linkedTo.archivedAt === null ? linkedTo.name : `the archived project ${linkedTo.name}`;
  return `Linked to ${holder}; picking it moves the link`;
}

/** The project that holds a folder's link now; null when linking the folder takes it from none. */
function holderOf(resolution: ProjectResolution): Project | null {
  switch (resolution.kind) {
    case "linked":
    case "archived":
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

/** An archived project as the projects list shows it: apart from the others, with its item counts and Restore. */
export interface ArchivedProjectRow {
  project: Project;
  /** Its items that are not archived themselves, which Restore puts back on the board. */
  onBoard: number;
  /** Its items that are archived themselves, and stay so after Restore. */
  archived: number;
}

/** The projects list in its two parts. */
export interface ProjectsList {
  active: Project[];
  archived: ArchivedProjectRow[];
}

/**
 * The projects list for a search: the projects on the board, and apart from them the archived
 * ones, each with the counts the board was pushed for it (`counts`), since their items are not.
 */
export function projectsList(projects: readonly Project[], counts: readonly ArchivedProjectCounts[], query: string): ProjectsList {
  const shown = projects.filter((project) => matchesProject(project, query));
  const countsOf = (project: Project) => counts.find((entry) => entry.projectId === project.id);
  return {
    active: activeProjects(shown),
    archived: shown
      .filter((project) => project.archivedAt !== null)
      .map((project) => ({ project, onBoard: countsOf(project)?.onBoard ?? 0, archived: countsOf(project)?.archived ?? 0 })),
  };
}

/** The key the new-project form suggests for a typed name, which no project uses or used; empty while there is no name. */
export function suggestedKey(name: string, projects: readonly Project[]): string {
  return name.trim() ? suggestKey(name, takenKeys(projects, null)) : "";
}

/** Search projects and folder choices alike, matching terms across fields in any order. */
function matchesTerms(query: string, fields: string[]): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = fields.join("\n").toLowerCase();
  return terms.every((term) => text.includes(term));
}

/** Match a Paseo folder by name, checkout path or the Better Projects key shown beside it. */
export function matchesFolder(folder: PaseoProject, query: string, key = ""): boolean {
  return matchesTerms(query, [folder.name, folder.rootPath, key]);
}

export function matchesProject(project: Project, query: string): boolean {
  const folders = project.links.flatMap((link) => [link.name ?? "", link.rootPath ?? ""]);
  return matchesTerms(query, [project.name, project.key, ...project.formerKeys, ...folders]);
}
