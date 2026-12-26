import type { AgentToolContext } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import { predecessorOf } from "paseo-plugin-core/contracts/continuity";
import {
  accessCovers,
  accessReach,
  activeProjects,
  effectiveAccess,
  type HolderPlace,
  type Project,
  type ProjectResolution,
  projectOfPaseo,
  projectText,
  reachableDefault,
  type SessionAccess,
  type StoredSessionAccess,
  sameName,
  type TaskProjectId,
} from "../shared/projects.js";
import { type Actor, type Assignee, projectKeyOf, projectOfKey, SYSTEM, type Task } from "../shared/tasks.js";
import { noProjectReason, sessionLocation, sessionPlace } from "./projects.js";
import { ArchivedProjectError, type TaskStore, UnknownKeyError } from "./store.js";

type Paseo = AgentToolContext["paseo"];

/*
 * Confinement: what the calling session's tools may work on. A session's access is its own project
 * plus added projects (from `/pboard`, `/ptask` or a handoff), or every project (`/pboard all`), and its tools
 * reach the items of the projects the access covers and nothing else: holding an item does not put
 * it in reach. A session holds only items within its access, which the plugin keeps by refusing an
 * agent's change that would break it and, for a change on Paseo's side, by the backstop in
 * `releaseLost`. This is a guardrail against agents wandering across projects, not access control,
 * and it is for agents only: the apps' requests go to the store unconfined.
 *
 * A call's reach is decided once, in `accessOf`, and every key and `project` argument of every
 * tool passes `itemOf`, `scopeOf` or `targetOf`, which refuse what is outside it. An archived
 * project is out of reach whatever the access: the store owns that (`ArchivedProjectError`), and
 * here only `findProject` adds to it.
 */

/** What one tool call may reach. */
export interface Access {
  agentId: string;
  cwd: string;
  /** The session's own project, or why it has none. */
  own: ProjectResolution;
  /** Folder defaults or an explicit override. */
  session: SessionAccess;
  /** Every project, archived ones too, as this call read them. */
  projects: readonly Project[];
  /** Where the session is for the backstop; null when a failed Paseo call left that a guess. */
  place: HolderPlace | null;
}

type NoProject = Exclude<ProjectResolution, { kind: "linked" }>;

/** The reach of the session that makes this call: its project and its effective access, both as they are now. */
export async function accessOf(context: AgentToolContext, store: TaskStore): Promise<Access> {
  const { agent, paseo } = context;
  // Every tool call passes here, so a failing Paseo call fails them all: say what failed.
  const { own, place } = await sessionLocation(paseo, agent, store).catch((err: unknown) => {
    throw new Error(`Could not find this session's project: ${errorMessage(err)}`, { cause: err });
  });
  const stored = await settledAccess(agent, store);
  const projects = await store.projects();
  return { agentId: agent.id, cwd: agent.cwd, own, session: effectiveAccess(stored, own, projects), projects, place };
}

/**
 * The session's stored access choice (`"default"` or explicit override). `agent.create.after`
 * settles a handoff successor's access from its predecessor's, but hooks are unordered and a first
 * tool call can come before that one has run, so a session whose access is not set yet is settled
 * here the same way.
 */
export async function settledAccess(
  agent: { id: string; metadata?: Readonly<Record<string, unknown>> | null | undefined },
  store: TaskStore,
): Promise<StoredSessionAccess> {
  const { access, set } = await store.access(agent.id);
  const predecessor = predecessorOf(agent);
  return set || predecessor === null ? access : store.inheritAccess(predecessor, agent.id);
}

/** The projects an access adds, in the order they were added, archived ones too. */
function addedProjects(session: SessionAccess, projects: readonly Project[]): Project[] {
  if (session.all) return [];
  return session.added.flatMap((id) => projects.find((project) => project.id === id) ?? []);
}

/** `/pboard PE HL`: the command that keeps a session's added projects and adds `key`, which is how the user widens it. */
function widenCommand(session: SessionAccess, projects: readonly Project[], key: string): string {
  const keys = [...addedProjects(session, projects).map((project) => project.key), key];
  return `/pboard ${[...new Set(keys)].join(" ")}`;
}

/** How the user widens the session to a project not named yet. */
const widenAny = (access: Access) =>
  `The user can widen this session to another project by typing ${widenCommand(access.session, access.projects, "KEY")} with that project's key, or to every project by typing /pboard all; you cannot run either command.`;

/** What the session's access covers, as its refusals name it. */
const reachText = (access: Access) => accessReach(access.own, access.session, access.projects);

/** Whether the session's access covers the project: never an archived one; see `accessCovers`. */
function covers(access: Access, projectId: TaskProjectId): boolean {
  const project = access.projects.find((candidate) => candidate.id === projectId);
  return project !== undefined && accessCovers(access.session, access.own, project);
}

/** What a session with neither a project nor an access beyond it is told, by the cause it has no project. */
const strandedText = (own: NoProject, cwd: string) =>
  `${noProjectReason(own, cwd)} Without a project of its own or added projects, this session can reach and hold no item. ` +
  "The user can widen it to a project by typing /pboard KEY, or to every project by typing /pboard all, or hand it an item by typing /ptask KEY; you cannot run these commands.";

/** Whether a session reaches no project at all: it has neither a project nor added projects nor `all`. */
export const reachesNothing = (own: ProjectResolution, session: SessionAccess): own is NoProject =>
  own.kind !== "linked" && !session.all && session.added.length === 0;

/** The one answer every tool gives a session that reaches no project at all; null for every other session. */
export function strandedAnswer(access: Access): string | null {
  return reachesNothing(access.own, access.session) ? strandedText(access.own, access.cwd) : null;
}

/** Throws the one answer for a session that can reach nothing. */
function mustReachSomething(access: Access): void {
  const stranded = strandedAnswer(access);
  if (stranded !== null) throw new Error(stranded);
}

/** Whether the session can work on the item: its project is in the session's access. */
export const accessible = (access: Access, task: Task): boolean => covers(access, task.projectId);

/**
 * The item a key names, for any use of it: to read or change it, or as a `parent` or `produced`
 * key. Throws for a key that names none, for an item of an archived project, and for one outside
 * the session's access, naming its project and what the user can do.
 */
export async function itemOf(access: Access, store: TaskStore, ref: string): Promise<Task> {
  mustReachSomething(access);
  const task = await store.resolve(ref);
  if (task && accessible(access, task)) return task;
  if (!task) throw new UnknownKeyError(ref);
  const named = ref.trim();
  const where = task.formerKeys.includes(named) ? `${named} was moved and is now ${task.key} in` : `${task.key} is in`;
  const key = projectKeyOf(task);
  throw new Error(
    `${where} the project ${projectText({ name: task.projectName, key })}, outside this session's access, which covers ${reachText(access)}. ` +
      `The user can hand it to this session by typing /ptask ${task.key}, or widen this session to its project by typing ${widenCommand(access.session, access.projects, key)}; you cannot run either command.`,
  );
}

/** What a listing covers: one project, or everything the session can reach. */
export type Scope = { kind: "project"; project: Project } | { kind: "reach" };

/** Everything the session can reach: every project its access covers. */
const WHOLE_REACH: Scope = { kind: "reach" };

/** Whether a listing with this scope shows the item: only items the session can work on, whatever the scope. */
export function selects(access: Access, scope: Scope, task: Task): boolean {
  return accessible(access, task) && (scope.kind === "reach" || task.projectId === scope.project.id);
}

/** How a listing's heading names its scope. */
export function describeScope(access: Access, scope: Scope): string {
  if (scope.kind === "project") return `project ${scope.project.name}`;
  if (access.session.all) return "all projects";
  const names = access.projects.filter((project) => covers(access, project.id)).map((project) => project.name);
  if (names.length === 0) return "no project this session can reach";
  return names.length === 1 ? `project ${names[0]}` : `projects ${names.join(", ")}`;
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
  /** `current` in a session that reaches other projects but has none of its own. */
  | { kind: "current-without-project"; own: NoProject };

/**
 * Reads a `project` argument and refuses a project outside the session's access. `all` is every
 * project the access covers. A key can spell one of the words (`ALL`, from a project named
 * "Alloy"), and a key is upper-case as typed. So the words as written here win, then a project by
 * key or name, and only then the words in another case.
 */
function namedBy(access: Access, reference: string): Named {
  mustReachSomething(access);
  const typed = reference.trim();
  const word = (text: string): Named | null => {
    if (text === "all") return { kind: "all" };
    if (text !== "current") return null;
    return access.own.kind === "linked"
      ? { kind: "project", project: access.own.project }
      : { kind: "current-without-project", own: access.own };
  };
  const exact = word(typed);
  if (exact) return exact;
  const project = findProject(access.projects, typed);
  if (project) {
    if (covers(access, project.id)) return { kind: "project", project };
    throw new Error(
      `This session's access covers ${reachText(access)}, not ${projectText(project)}. ` +
        `The user can widen this session to it by typing ${widenCommand(access.session, access.projects, project.key)}; you cannot run that command.`,
    );
  }
  const other = word(typed.toLowerCase());
  if (other) return other;
  // A confined session can name its own projects only; say so, or the names read as every project there is.
  if (!access.session.all)
    throw new Error(`No project "${reference}" that this session can name: its access covers ${reachText(access)}. ${widenAny(access)}`);
  const nameable = activeProjects(access.projects);
  const known =
    nameable.length > 0
      ? `Projects: ${nameable.map(projectText).join(", ")}`
      : "There are no projects yet; the user creates them in the Paseo app";
  throw new Error(`No project "${reference}". Name a project by its key or name. ${known}.`);
}

/**
 * What a listing's `project` argument selects; without one, everything the session can reach.
 * `current` in a session without a project of its own is everything it can reach.
 */
export function scopeOf(access: Access, reference: string | undefined): Scope {
  if (reference === undefined) {
    mustReachSomething(access);
    return WHOLE_REACH;
  }
  const named = namedBy(access, reference);
  return named.kind === "project" ? named : WHOLE_REACH;
}

/** Only task_create can omit its destination. An explicit "current" always means the project board. */
export function targetOf(access: Access, reference: string | undefined): Project {
  if (reference === undefined) {
    mustReachSomething(access);
    const preferred = reachableDefault(access.session, access.own, access.projects);
    if (preferred) return preferred;
    const reason = access.own.kind === "linked" ? "" : `${noProjectReason(access.own, access.cwd)} `;
    throw new Error(`${reason}No accessible creation default. Pass a board key as project. task_projects lists them.`);
  }
  const named = namedBy(access, reference);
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

/** The projects `task_projects` shows the session: those its access covers. */
export function shownProjects(access: Access): Project[] {
  return access.projects.filter((project) => covers(access, project.id));
}

/**
 * The archived projects the session's access adds, which cover nothing until restored:
 * `task_projects` lists them, since the commands it prints keep their keys.
 */
export const archivedAdded = (access: Access): Project[] =>
  addedProjects(access.session, access.projects).filter((project) => project.archivedAt !== null);

/** What `task_projects` adds for a session whose access is not `all`. */
export const othersHidden = (access: Access) => `Other projects are not listed: this session works on these only. ${widenAny(access)}`;

/** The project an item of the board is in, as this call read the projects. */
function projectOf(access: Access, task: Task): Project {
  const project = access.projects.find((candidate) => candidate.id === task.projectId);
  if (!project) throw new Error(`The project of ${task.key} changed during this call; try again.`);
  return project;
}

/** Another session, as an agent hands it an item or moves one it holds: who it is and what it reaches. */
interface OtherSession {
  assignee: Assignee;
  own: ProjectResolution;
  session: SessionAccess;
}

const sessionText = (assignee: Assignee) => `${assignee.title ?? "untitled session"} (${assignee.agentId})`;

/** Another session as Paseo knows it now; null when Paseo no longer does. Throws, naming it, when a Paseo call fails. */
async function otherSession(access: Access, store: TaskStore, paseo: Paseo, agentId: string): Promise<OtherSession | null> {
  const found = await sessionPlace(paseo, agentId);
  if (!found) return null;
  const stored = await settledAccess({ id: agentId, metadata: found.session.metadata }, store);
  const own = projectOfPaseo(access.projects, found.paseoProjectId);
  return { assignee: { agentId, title: found.session.title ?? null }, own, session: effectiveAccess(stored, own, access.projects) };
}

/**
 * How the user widens another session to `project`, which only the user can; with `handover`, the
 * item it can also hand that session with `/ptask`, which adds the item's project as it is now.
 */
function widenOther(other: OtherSession, projects: readonly Project[], project: Project, handover?: Task): string {
  const widen = `The user can widen that session to it by typing ${widenCommand(other.session, projects, project.key)} in it`;
  if (!handover) return `${widen}; you cannot run that command.`;
  return `${widen}, or hand it over by typing /ptask ${handover.key} in that session; you cannot run either command.`;
}

/**
 * The assignee `assign` names for `task`: `me`, `none`, or another session, which must reach the
 * project the item is in once the call is done, `target` when the call moves it. Throws for a
 * session Paseo does not know.
 */
export async function assigneeFor(
  access: Access,
  store: TaskStore,
  context: AgentToolContext,
  reference: string,
  task: Task,
  target: Project | undefined,
): Promise<Assignee | null> {
  const wanted = reference.trim();
  if (wanted.toLowerCase() === "none") return null;
  // The session reaches the item and the project it moves to, or the tool refused already.
  if (wanted.toLowerCase() === "me") return { agentId: context.agent.id, title: context.agent.title };
  const other = await otherSession(access, store, context.paseo, wanted);
  if (!other) throw new Error(`No Paseo session ${wanted}.`);
  const final = target ?? projectOf(access, task);
  if (accessCovers(other.session, other.own, final)) return other.assignee;
  // `/ptask` hands the item over where it is, so it helps only when the call does not move it.
  const handover = final.id === task.projectId ? task : undefined;
  throw new Error(
    `${task.key} cannot go to ${sessionText(other.assignee)}: that session cannot reach the project ${projectText(final)}. ${widenOther(other, access.projects, final, handover)}`,
  );
}

/** Throws when moving `task` to `project` would leave it with a holder other than the caller that cannot reach it. */
export async function checkHolderReaches(access: Access, store: TaskStore, paseo: Paseo, task: Task, project: Project): Promise<void> {
  const holder = task.assignee;
  if (!holder || holder.agentId === access.agentId || project.id === task.projectId) return;
  const other = await otherSession(access, store, paseo, holder.agentId);
  if (!other) throw new Error(`${task.key} is held by ${sessionText(holder)}, which Paseo no longer knows, so it stays where it is.`);
  if (accessCovers(other.session, other.own, project)) return;
  throw new Error(
    `${task.key} is held by ${sessionText(other.assignee)}, which cannot reach the project ${projectText(project)}, so it stays where it is. ${widenOther(other, access.projects, project)}`,
  );
}

/** Internal signal: the receiving session's stored access alone does not cover the item, so ask Paseo where it is. */
class NeedsSessionPlace extends Error {}

/**
 * Assigns `id` to `assignee` (or unassigns with null) while checking inside the store's write
 * transaction that the receiving session's access covers the item's current project, so a
 * concurrent move, unlink or access change cannot leave an item held outside its holder's access.
 * Paseo is asked where the session is only when `all` or added projects do not cover the project
 * already. Leaves missing, archived-item and archived-project errors to the store, and throws,
 * naming the session, when a Paseo call fails.
 */
export async function assignWithAccess(
  store: TaskStore,
  paseo: Paseo,
  id: number,
  assignee: Assignee | null,
  takeover: boolean,
  actor: Actor,
): Promise<Task> {
  if (!assignee) return store.assign(id, null, takeover, actor);
  const fast = await store
    .assign(id, assignee, takeover, actor, ({ task, projects, access }) => {
      const project = projects.find((candidate) => candidate.id === task.projectId);
      if (!project || !access || access === "default" || !accessCovers(access, { kind: "none" }, project)) throw new NeedsSessionPlace();
    })
    .catch((err: unknown) => {
      if (err instanceof NeedsSessionPlace) return null;
      throw err;
    });
  if (fast !== null) return fast;

  const found = await sessionPlace(paseo, assignee.agentId);
  if (!found) {
    // Run through `store.assign` so missing or archived errors still win if the item changed meanwhile.
    return store.assign(id, assignee, takeover, actor, ({ task }) => {
      throw new Error(`Paseo no longer knows the session ${assignee.agentId}, so ${task.key} cannot be assigned to it.`);
    });
  }
  await settledAccess({ id: assignee.agentId, metadata: found.session.metadata }, store);
  return store.assign(id, assignee, takeover, actor, ({ task, projects, access }) => {
    const project = projects.find((candidate) => candidate.id === task.projectId);
    if (!project) throw new Error(`Project ${task.projectId} does not exist.`);
    const own = projectOfPaseo(projects, found.paseoProjectId);
    const effective = effectiveAccess(access ?? "default", own, projects);
    if (accessCovers(effective, own, project)) return;
    const name = `“${found.session.title ?? assignee.agentId}”`;
    throw new Error(
      `${task.key} is in the project ${projectText(project)}, which is outside the access of ${name}. ` +
        `Add ${project.key} under Access in that session's Tasks dialog, or type ${widenCommand(effective, projects, project.key)} or /ptask ${task.key} in that session.`,
    );
  });
}

/**
 * The backstop for a change on Paseo's side, such as a workspace moved to another Paseo project:
 * releases the items the session holds outside its access, as the system, and returns them. Only
 * when the session's place is certain: a guess releases nothing.
 */
export async function releaseLost(access: Access, store: TaskStore): Promise<Task[]> {
  if (access.place === null || !(await store.holders()).includes(access.agentId)) return [];
  return store.releaseOutsideAccess(access.agentId, { places: new Map([[access.agentId, access.place]]), actor: SYSTEM });
}
