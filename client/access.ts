import {
  accessCovers,
  activeProjects,
  OWN_ONLY,
  type Project,
  type ProjectResolution,
  type SessionAccess,
  type TaskProjectId,
} from "../shared/projects";
import { type AccessByKey, type AccessRequest, type Assignee, accessReach, type ReleasedItem, type Task } from "../shared/tasks";

/*
 * The decisions behind a session's access in the apps, as plain functions the suite tests without
 * React: the Tasks dialog's Access row, which projects the dialog lists, which assign buttons are
 * off, and what a change that released items says. The daemon decides for real: what the app shows
 * here follows the pushed board and can differ from it for a moment.
 */

/** The session a pill's dialog belongs to: who it is, and its own project as the pill resolved it, null for none. */
export interface DialogSession extends Assignee {
  ownProjectId: TaskProjectId | null;
}

/** The session as an assignment names it. */
export const assigneeOf = ({ agentId, title }: DialogSession): Assignee => ({ agentId, title });

/** A session's access as the pushed board has it: own only when the board names none. */
export const accessIn = (sessionAccess: Readonly<Record<string, SessionAccess>>, agentId: string): SessionAccess =>
  sessionAccess[agentId] ?? OWN_ONLY;

/**
 * The added projects that widen a session beyond its own project, in the order they were added,
 * archived ones too. The own project can be stored as added (by the upgrade, a handoff, or
 * `/pboard` naming it), and it is in the access anyway, so it does not count. Empty for `all`.
 */
export function addedBeyondOwn(access: SessionAccess, ownProjectId: TaskProjectId | null): TaskProjectId[] {
  return access.all ? [] : access.added.filter((id) => id !== ownProjectId);
}

/** Whether a session's access reaches beyond its own project: `all`, or a project added besides the own one. */
export const isWidened = (access: SessionAccess, ownProjectId: TaskProjectId | null): boolean =>
  access.all || addedBeyondOwn(access, ownProjectId).length > 0;

/** The Access row's three choices. */
export type AccessChoice = "own" | "all" | "selected";

/**
 * The choice the Access row shows. `selecting` is true while the user chose Selected but has not
 * picked a project yet, which changes nothing until a project is picked.
 */
export function accessChoice(access: SessionAccess, ownProjectId: TaskProjectId | null, selecting: boolean): AccessChoice {
  if (selecting) return "selected";
  if (access.all) return "all";
  return addedBeyondOwn(access, ownProjectId).length > 0 ? "selected" : "own";
}

/** The access a choice sets at once; null for Selected, which waits for a project to be picked. */
export function accessOfChoice(choice: AccessChoice): SessionAccess | null {
  if (choice === "all") return { all: true };
  return choice === "own" ? OWN_ONLY : null;
}

/** The added projects as the row's chips show them: those beyond the own project, archived ones too. */
export function addedProjects(access: SessionAccess, ownProjectId: TaskProjectId | null, projects: readonly Project[]): Project[] {
  return addedBeyondOwn(access, ownProjectId).flatMap((id) => projects.find((project) => project.id === id) ?? []);
}

/**
 * The projects the row's picker offers to add: not archived, which cannot be added, not added
 * already, and not the session's own project, which the access has anyway.
 */
export function addableProjects(access: SessionAccess, ownProjectId: TaskProjectId | null, projects: readonly Project[]): Project[] {
  const added = access.all ? [] : access.added;
  return activeProjects(projects).filter((project) => project.id !== ownProjectId && !added.includes(project.id));
}

/** The access with `projectId` added; from `all`, that project alone. */
export function withAdded(access: SessionAccess, projectId: TaskProjectId): SessionAccess {
  if (access.all) return { all: false, added: [projectId] };
  return access.added.includes(projectId) ? access : { all: false, added: [...access.added, projectId] };
}

/**
 * The access without the added project `projectId`. Removing the last project beyond the own one
 * leaves the own project only, as the Own project choice does.
 */
export function withoutAdded(access: SessionAccess, projectId: TaskProjectId, ownProjectId: TaskProjectId | null): SessionAccess {
  if (access.all) return access;
  const added = access.added.filter((id) => id !== projectId);
  return addedBeyondOwn({ all: false, added }, ownProjectId).length === 0 ? OWN_ONLY : { all: false, added };
}

/** The request that sets exactly this access. */
export function accessRequest(access: SessionAccess): AccessRequest {
  if (access.all) return "all";
  const [first, ...rest] = access.added;
  return first === undefined ? "own" : { projectIds: [first, ...rest] };
}

/** The own project as `accessCovers` reads it. */
function ownResolution(projects: readonly Project[], ownProjectId: TaskProjectId | null): ProjectResolution {
  const own = projects.find((project) => project.id === ownProjectId && project.archivedAt === null);
  return own ? { kind: "linked", project: own } : { kind: "none" };
}

/**
 * Why the dialog's "Assign to this session" and "Take over" are off for `task`: the project the
 * session's access lacks, and where to add it; null when the access covers the item. The daemon
 * checks again and has the last word.
 */
export function assignBlock(
  task: Pick<Task, "projectId">,
  access: SessionAccess,
  ownProjectId: TaskProjectId | null,
  projects: readonly Project[],
): string | null {
  const project = projects.find((candidate) => candidate.id === task.projectId);
  if (!project || accessCovers(access, ownResolution(projects, ownProjectId), project)) return null;
  return `This session's access lacks ${project.name} (${project.key}); add it under Access to assign this item here.`;
}

/**
 * The projects whose open items the dialog lists: the own project first, then the added ones that
 * are not archived. With `all` only the own project, as without added projects.
 */
export function listedProjects(access: SessionAccess, own: Project | null, projects: readonly Project[]): Project[] {
  const added = addedProjects(access, own?.id ?? null, projects).filter((project) => project.archivedAt === null);
  return own ? [own, ...added] : added;
}

/** Where the dialog's New task and New note start: the own project, else the first added project; null for neither. */
export const newItemProject = (access: SessionAccess, own: Project | null, projects: readonly Project[]): Project | null =>
  listedProjects(access, own, projects)[0] ?? null;

/** How a released item reads in a confirmation: key, title and the session that holds it. */
export const releasedLine = ({ key, title, assignee }: ReleasedItem) => `${key} · ${title} (${assignee.title ?? "untitled session"})`;

/** The success line of a change, with the items it released, if any. */
export function doneText(done: string, released: readonly ReleasedItem[]): string {
  return released.length === 0 ? done : `${done}; released ${released.map((item) => item.key).join(", ")}`;
}

/** What the app says when the agents of some sessions could not be told what a change took from them. */
export function untoldText(untold: readonly string[]): string | null {
  if (untold.length === 0) return null;
  return `The change stands, but telling ${untold.map((name) => `“${name}”`).join(", ")} what ${untold.length === 1 ? "it" : "they"} lost failed.`;
}

/** What the app says when an access was set but its agent could not be told; `retry` says how to tell it again. */
export function accessUntoldText(access: AccessByKey, released: readonly string[], reason: string, retry: string): string {
  const lost = released.length > 0 ? ` and no longer holds ${released.join(", ")}` : "";
  return `This session's agent now reaches ${accessReach(access)}${lost}, but telling it failed (${reason}). ${retry}`;
}
