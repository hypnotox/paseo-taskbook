import type { AgentToolContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { activeProjects, type Project, type ProjectResolution, type SessionAccess, sameName } from "../shared/projects.js";
import { projectKeyOf, projectOfKey, type Task } from "../shared/tasks.js";
import { noProjectReason, sessionProject } from "./projects.js";
import { ArchivedProjectError, type TaskStore, UnknownKeyError } from "./store.js";

/*
 * Confinement: what the calling session's tools may work on. A session works on its own project
 * and on the items it holds; the user widens it to every project with `/pboard all` (the grant).
 * This is a guardrail against agents wandering across projects, not access control, and it is for
 * agents only: the apps' requests go to the store unconfined.
 *
 * A call's reach is decided once, in `accessOf`, and every key and `project` argument of every
 * tool passes `itemOf`, `scopeOf` or `targetOf`, which refuse what is outside it. An archived
 * project is out of reach whatever the grant: the store owns that (`ArchivedProjectError`), and
 * here only `findProject` adds to it.
 */

/** Metadata paseo-continuity puts on the session that continues another after a handoff. */
const PREDECESSOR_KEY = "paseo-continuity.predecessor";

/** The session this one continues after a handoff; null for every other session. */
export function predecessorOf(agent: Pick<PluginHookAgent, "metadata">): string | null {
  const predecessor = agent.metadata[PREDECESSOR_KEY];
  return typeof predecessor === "string" ? predecessor : null;
}

/** What one tool call may reach. */
export interface Access {
  agentId: string;
  cwd: string;
  /** The session's own project, or why it has none. */
  own: ProjectResolution;
  /** The grant from `/pboard all`: every project that is not archived. */
  granted: boolean;
}

type NoProject = Exclude<ProjectResolution, { kind: "linked" }>;

/** The reach of the session that makes this call: its project and its grant, both as they are now. */
export async function accessOf(context: AgentToolContext, store: TaskStore): Promise<Access> {
  const { agent, paseo } = context;
  // Every tool call passes here, so a failing Paseo call fails them all: say what failed.
  const own = await sessionProject(paseo, agent, store).catch((err: unknown) => {
    throw new Error(`Could not find this session's project: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  });
  return { agentId: agent.id, cwd: agent.cwd, own, granted: (await settledAccess(agent, store)).all };
}

/**
 * The session's access from `/pboard`. `agent.create.after` settles a handoff successor's access
 * from its predecessor's, but hooks are unordered and a first tool call can come before that one
 * has run, so a session whose access is not set yet is settled here the same way.
 */
export async function settledAccess(agent: Pick<PluginHookAgent, "id" | "metadata">, store: TaskStore): Promise<SessionAccess> {
  const { access, set } = await store.access(agent.id);
  const predecessor = predecessorOf(agent);
  return set || predecessor === null ? access : store.inheritAccess(predecessor, agent.id);
}

/** `webshop (WEB)`: a project by the two things a `project` argument can name it with. */
export const projectText = (project: Pick<Project, "name" | "key">) => `${project.name} (${project.key})`;

const WIDEN = "The user can widen this session to every project by typing /pboard all; you cannot run that command.";

/** What a session with neither a project nor the grant is told, by the cause it has no project. */
const strandedText = (own: NoProject, cwd: string) =>
  `${noProjectReason(own, cwd)} Without a project, the task tools reach only the items this session holds: task_list with mine lists them, and the user can hand one over by typing /ptask KEY. ${WIDEN}`;

/**
 * The one answer every tool gives a session that has neither a project nor the grant; null for
 * every other session. Such a session still works on the items it holds.
 */
export function strandedAnswer(access: Access): string | null {
  return access.granted || access.own.kind === "linked" ? null : strandedText(access.own, access.cwd);
}

/** The project a session without the grant is confined to. Throws the one answer when it has none. */
function confinedTo(access: Access): Project {
  if (access.own.kind === "linked") return access.own.project;
  throw new Error(strandedText(access.own, access.cwd));
}

/**
 * Whether the session can work on the item: it is in the session's project, or the session holds
 * it, or the session has the grant. Items of archived projects never get here.
 */
export function accessible(access: Access, task: Task): boolean {
  if (access.granted || task.assignee?.agentId === access.agentId) return true;
  return access.own.kind === "linked" && task.projectId === access.own.project.id;
}

/**
 * The item a key names, for any use of it: to read or change it, or as a `parent` or `produced`
 * key. Throws for a key that names none, for an item of an archived project, and for one outside
 * the session's reach, naming its project and what the user can do.
 */
export async function itemOf(access: Access, store: TaskStore, ref: string): Promise<Task> {
  const task = await store.resolve(ref);
  if (task && accessible(access, task)) return task;
  // With the grant every item is accessible, so there only a key that names none gets here.
  const own = access.granted ? null : confinedTo(access);
  if (!task || !own) throw new UnknownKeyError(ref);
  const named = ref.trim();
  const where = task.formerKeys.includes(named) ? `${named} was moved and is now ${task.key} in` : `${task.key} is in`;
  throw new Error(
    `${where} the project ${projectText({ name: task.projectName, key: projectKeyOf(task) })}, outside this session's project ${projectText(own)}. ` +
      `The user can hand it to this session by typing /ptask ${task.key}, or widen this session to every project by typing /pboard all; you cannot run either command.`,
  );
}

/** What a listing covers: one project, or everything the session can reach. */
export type Scope = { kind: "project"; project: Project } | { kind: "reach" };

/**
 * Everything the session can reach: every project with the grant, else its own project and the
 * items it holds in others, which for a session without a project are all it has.
 */
export const WHOLE_REACH: Scope = { kind: "reach" };

/** Whether a listing with this scope shows the item: only items the session can work on, whatever the scope. */
export function selects(access: Access, scope: Scope, task: Task): boolean {
  return accessible(access, task) && (scope.kind === "reach" || task.projectId === scope.project.id);
}

/** How a listing's heading names its scope. */
export function describeScope(access: Access, scope: Scope): string {
  if (scope.kind === "project") return `project ${scope.project.name}`;
  if (access.granted) return "all projects";
  return access.own.kind === "linked"
    ? `project ${access.own.project.name} and the items you hold in other projects`
    : "the items you hold";
}

/**
 * The project a `project` argument names: by its current or a former key as typed, else by its
 * name without regard to case; null when it names none. Ids and root paths name nothing. Throws
 * `ArchivedProjectError` for an archived project, which no tool can reach.
 */
function findProject(projects: readonly Project[], reference: string): Project | null {
  const project = projectOfKey(projects, reference) ?? projects.find((candidate) => sameName(candidate.name, reference)) ?? null;
  if (project && project.archivedAt !== null) throw new ArchivedProjectError(project, null);
  return project;
}

/** What a `project` argument names, for a session that may name it. */
type Named =
  | { kind: "project"; project: Project }
  | { kind: "all" }
  /** `current` in a session that has the grant but no project of its own. */
  | { kind: "current-without-project"; own: NoProject };

/**
 * Reads a `project` argument and refuses what the session may not name: without the grant, every
 * project but its own, and `all`. A key can spell one of the words (`ALL`, from a project named
 * "Alloy"), and a key is upper-case as typed. So the words as written here win, then a project by
 * key or name, and only then the words in another case.
 */
async function namedBy(access: Access, store: TaskStore, reference: string): Promise<Named> {
  const own = access.granted ? null : confinedTo(access);
  const refuse = (confined: Project, what: string): never => {
    throw new Error(`This session works on its own project, ${projectText(confined)}, and not on ${what}. ${WIDEN}`);
  };
  const typed = reference.trim();
  const word = (text: string): Named | null => {
    if (text === "all") return own ? refuse(own, "all projects") : { kind: "all" };
    if (text !== "current") return null;
    return access.own.kind === "linked"
      ? { kind: "project", project: access.own.project }
      : { kind: "current-without-project", own: access.own };
  };
  const exact = word(typed);
  if (exact) return exact;
  const projects = await store.projects();
  const project = findProject(projects, typed);
  if (project) return own && project.id !== own.id ? refuse(own, projectText(project)) : { kind: "project", project };
  const other = word(typed.toLowerCase());
  if (other) return other;
  // A confined session can name its own project only; say so, or the one name reads as every project there is.
  if (own)
    throw new Error(`No project "${reference}" that this session can name: it works on its own project, ${projectText(own)}. ${WIDEN}`);
  const nameable = activeProjects(projects);
  const known =
    nameable.length > 0
      ? `Projects: ${nameable.map(projectText).join(", ")}`
      : "There are no projects yet; the user creates them in the Paseo app";
  throw new Error(`No project "${reference}". Name a project by its key or name. ${known}.`);
}

/**
 * What a listing's `project` argument selects; without one, everything the session can reach.
 * `current` in a session with the grant and no project is every project.
 */
export async function scopeOf(access: Access, store: TaskStore, reference: string | undefined): Promise<Scope> {
  if (reference === undefined) {
    if (!access.granted) confinedTo(access);
    return WHOLE_REACH;
  }
  const named = await namedBy(access, store, reference);
  return named.kind === "project" ? named : WHOLE_REACH;
}

/** The one project a new item goes to or an item moves to: without the grant, the session's own only. */
export async function targetOf(access: Access, store: TaskStore, reference: string): Promise<Project> {
  const named = await namedBy(access, store, reference);
  switch (named.kind) {
    case "project":
      return named.project;
    case "all":
      throw new Error('An item belongs to one project, not "all".');
    case "current-without-project":
      throw new Error(`${noProjectReason(named.own, access.cwd)} Name a project instead of "current"; task_projects lists them.`);
    default:
      return named satisfies never;
  }
}

/** The projects `task_projects` shows the session: every project that is not archived with the grant, else its own. */
export function shownProjects(access: Access, projects: readonly Project[]): Project[] {
  const own = access.own.kind === "linked" ? access.own.project.id : null;
  return activeProjects(projects).filter((project) => access.granted || project.id === own);
}

/** What `task_projects` adds for a session it shows only its own project. */
export const OTHERS_HIDDEN = `Other projects are not listed: this session works on its own project. ${WIDEN}`;
