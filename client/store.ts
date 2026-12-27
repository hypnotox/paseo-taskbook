import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { errorMessage } from "paseo-plugin-core";
import { useSyncExternalStore } from "react";
import type { PaseoProject, PaseoProjectId, Project, SessionAccess, TaskProjectId } from "../shared/projects";
import {
  type AccessRequest,
  type ArchivedProjectCounts,
  type Assignee,
  accessNotice,
  archivedTasksRpc,
  archiveProjectRpc,
  archiveTaskRpc,
  assignTaskRpc,
  type BulkAction,
  bulkTasksRpc,
  type CreateInput,
  claimTaskRpc,
  createProjectRpc,
  createTaskRpc,
  type DetachedTask,
  type Draft,
  type DraftScope,
  deleteTaskRpc,
  draftClearRpc,
  draftGetRpc,
  draftPutRpc,
  type FormFields,
  getTaskRpc,
  type ItemChange,
  type ItemRef,
  linkProjectRpc,
  type NewProject,
  type ProjectChange,
  paseoProjectsRpc,
  previewReleaseRpc,
  type ReleasingChange,
  relatedTasksRpc,
  renameProjectRpc,
  resolveTaskRpc,
  restoreProjectRpc,
  restoreTaskRpc,
  setAccessRpc,
  setDefaultBoardRpc,
  setProjectDefaultAccessRpc,
  setProjectKeyRpc,
  type Task,
  type TaskEvent,
  taskHistoryRpc,
  type UpdatePatch,
  unlinkProjectRpc,
  updateTaskRpc,
  watchTasks,
} from "../shared/tasks";

/**
 * The client's copy of the board: the daemon pushes every project and item after each change, so
 * the board, the pills and the dialogs on every device show the same. `tasks` holds tasks, epics
 * and notes, but no archived ones; those are read-only and load on demand (`archivedTasks`, `relatedTasks`, `getTask`,
 * `resolveTask`), apart from the archived epics' keys and titles. The items of archived projects
 * are in neither: only their counts are known here.
 */
export interface BoardState {
  status: "loading" | "ready" | "error";
  error: string | null;
  tasks: readonly Task[];
  /** Every task project with its links, by name, archived ones too. */
  projects: readonly Project[];
  /** The archived epics of tasks in `tasks`, by key and title (`epicOf`). */
  archivedEpics: readonly ItemRef[];
  /** How many items each archived project holds. */
  archivedProjects: readonly ArchivedProjectCounts[];
  /** By agent id, the explicit access override of every session not following its project's default. */
  sessionAccess: Readonly<Record<string, SessionAccess>>;
}

const EMPTY: BoardState = {
  status: "loading",
  error: null,
  tasks: [],
  projects: [],
  archivedEpics: [],
  archivedProjects: [],
  sessionAccess: {},
};
let state: BoardState = EMPTY;
let client: PluginClientContext | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<BoardState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBoard(): BoardState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

/** The board as this client has it now, for code outside components such as `/ptask`. */
export const currentBoard = (): BoardState => state;

/** The running plugin's client, for RPCs; throws while the plugin is stopped. */
export function connected(): PluginClientContext {
  if (!client) throw new Error("Task board is not running");
  return client;
}

export function createTask(input: CreateInput): Promise<Task> {
  return connected().rpc(createTaskRpc, input);
}

/** Changes the item; a move of a held item out of its holder's access releases it (see `updateTaskRpc`). */
export function updateTask(id: number, patch: UpdatePatch): Promise<ItemChange> {
  return connected().rpc(updateTaskRpc, { id, patch });
}

export function bulkTasks(ids: number[], action: BulkAction): Promise<{ changed: number }> {
  return connected().rpc(bulkTasksRpc, { ids, action });
}

export async function deleteTask(id: number): Promise<void> {
  await connected().rpc(deleteTaskRpc, { id });
}

/** Assigns the task to a session, or unassigns it with null. */
export function assignTask(id: number, assignee: Assignee | null, takeover = false): Promise<Task> {
  return connected().rpc(assignTaskRpc, { id, assignee, takeover });
}

/** A new project; with `paseoProjectId`, linked to that folder in the same step, which can release items. */
export function createProject(input: NewProject): Promise<ProjectChange> {
  return connected().rpc(createProjectRpc, input);
}

export function renameProject(id: TaskProjectId, name: string): Promise<Project> {
  return connected().rpc(renameProjectRpc, { id, name });
}

export function setProjectKey(id: TaskProjectId, key: string): Promise<Project> {
  return connected().rpc(setProjectKeyRpc, { id, key });
}

export async function setDefaultBoard(paseoProjectId: PaseoProjectId, id: TaskProjectId | null): Promise<void> {
  await connected().rpc(setDefaultBoardRpc, { paseoProjectId, id });
}

/** Add a meta membership or replace a project board's folder. */
export function linkProject(id: TaskProjectId, paseoProjectId: PaseoProjectId, detached: DetachedTask[] = []): Promise<ProjectChange> {
  return connected().rpc(linkProjectRpc, { id, paseoProjectId, detached });
}

/** Removes a folder's link; can release items. */
export function unlinkProject(id: TaskProjectId, paseoProjectId: PaseoProjectId, detached: DetachedTask[] = []): Promise<ProjectChange> {
  return connected().rpc(unlinkProjectRpc, { id, paseoProjectId, detached });
}

/** Sets a project's default board access for `"default"` sessions in it; narrowing can release items. */
export function setProjectDefaultAccess(id: TaskProjectId, access: SessionAccess): Promise<ProjectChange> {
  return connected().rpc(setProjectDefaultAccessRpc, { id, access });
}

/**
 * Takes the project and its items off the board and out of every session's reach, releases items
 * held in it, and when it had widened default access and linked folders, releases cross-project
 * items held by `"default"` sessions in those folders.
 */
export function archiveProject(id: TaskProjectId): Promise<ProjectChange> {
  return connected().rpc(archiveProjectRpc, { id });
}

/** Brings an archived project back with its items as they were. */
export function restoreProject(id: TaskProjectId): Promise<Project> {
  return connected().rpc(restoreProjectRpc, { id });
}

/** Paseo's projects, the folders a project can be linked to, as the daemon lists them now. */
export async function paseoProjects(): Promise<PaseoProject[]> {
  return (await connected().rpc(paseoProjectsRpc, {})).projects;
}

/** The task's history, newest first. */
export async function taskHistory(id: number): Promise<TaskEvent[]> {
  return (await connected().rpc(taskHistoryRpc, { id })).events;
}

/** Takes the item off the board in the status it has, releasing it; it is read-only until restored. */
export function archiveTask(id: number): Promise<Task> {
  return connected().rpc(archiveTaskRpc, { id });
}

/** Brings an archived item back to the board with its status unchanged. */
export function restoreTask(id: number): Promise<Task> {
  return connected().rpc(restoreTaskRpc, { id });
}

/** A page of archived items matching `query` in one project, or in all (null). */
export function archivedTasks(query: string, projectId: TaskProjectId | null, offset: number, limit: number) {
  return connected().rpc(archivedTasksRpc, { query, projectId, offset, limit });
}

/** The archived items related to an item, which the pushed board leaves out. */
export async function relatedTasks(id: number): Promise<Task[]> {
  return (await connected().rpc(relatedTasksRpc, { id })).items;
}

/** One item, archived ones too; null when it was deleted, or its project was archived. */
export async function getTask(id: number): Promise<Task | null> {
  return (await connected().rpc(getTaskRpc, { id })).task;
}

/** The item a key names, archived ones too; null when no item has it. Fails for an item of an archived project. */
export async function resolveTask(ref: string): Promise<Task | null> {
  return (await connected().rpc(resolveTaskRpc, { ref })).task;
}

/** How long an opening editor waits for its stored draft before it shows the task without it. */
const DRAFT_LOAD_TIMEOUT_MS = 2000;

/** The stored draft; null when there is none, or it could not be read in time. */
export async function loadDraft(scope: DraftScope): Promise<Draft | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DRAFT_LOAD_TIMEOUT_MS);
  });
  try {
    const read = connected()
      .rpc(draftGetRpc, { scope })
      .then(({ draft }) => draft);
    return await Promise.race([read, timeout]);
  } catch (err) {
    console.warn(`[taskbook] reading the draft failed: ${errorMessage(err)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs a draft write in the background; a failure is only logged, since typing goes on. */
async function quietly(what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.warn(`[taskbook] ${what} failed: ${errorMessage(err)}`);
  }
}

export function putDraft(scope: DraftScope, fields: FormFields, baseUpdatedAt: string | null): void {
  void quietly("saving the draft", () => connected().rpc(draftPutRpc, { scope, fields, baseUpdatedAt }));
}

export function clearDraft(scope: DraftScope): Promise<void> {
  return quietly("clearing the draft", () => connected().rpc(draftClearRpc, { scope }));
}

/**
 * What a change would release for lost access, for its confirmation; an access the Access row
 * cannot set answers why instead.
 */
export function previewRelease(change: ReleasingChange) {
  return connected().rpc(previewReleaseRpc, change);
}

/** What setting a session's access did: refused, saying why, or set, with why telling its agent failed when it did. */
export type AccessSet = { ok: false; message: string } | { ok: true; reach: string; released: string[]; untold: string | null };

/**
 * Sets a session's access exactly, for `/pboard` and the Access row, then tells its agent in a
 * message that waits for a running turn instead of interrupting it. The access stands when telling
 * fails.
 */
export async function setSessionAccess(
  context: Pick<PluginClientContext, "rpc" | "paseo">,
  agentId: string,
  access: AccessRequest,
): Promise<AccessSet> {
  const result = await context.rpc(setAccessRpc, { agentId, access });
  if (!result.ok) return result;
  try {
    await context.paseo.agents.ref(agentId).send(accessNotice(result.reach, result.released), { activeTurnBehavior: "queue" });
    return { ...result, untold: null };
  } catch (err) {
    return { ...result, untold: errorMessage(err) };
  }
}

export function claimTask(rpc: PluginClientContext["rpc"], ref: string, assignee: Assignee, takeover: boolean) {
  return rpc(claimTaskRpc, { ref, assignee, takeover });
}

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/** Keeps the board subscribed across disconnects until the returned stop runs. */
export function startStore(context: PluginClientContext): () => void {
  client = context;
  let delay = INITIAL_RETRY_MS;
  let cancel: (() => void) | null = null;

  function watch() {
    // The cleanup identifies this attempt even before subscribe returns its handle.
    let handle: PluginSubscriptionHandle | undefined;
    const release = () => handle?.();
    cancel = release;

    function retry(error: string) {
      if (cancel !== release) return;
      const timer = setTimeout(watch, delay);
      cancel = () => clearTimeout(timer);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
      release();
      set({ status: "error", error });
    }

    try {
      handle = context.subscribe(
        watchTasks,
        {},
        (snapshot) => {
          if (cancel !== release) return;
          delay = INITIAL_RETRY_MS;
          set({ ...snapshot, status: "ready", error: null });
        },
        { onClosed: ({ error }) => retry(error?.message ?? "The task board closed") },
      );
    } catch (error) {
      retry(errorMessage(error));
      return;
    }
    handle.ready.catch((error: unknown) => retry(errorMessage(error)));
    // A synchronous closure scheduled a retry before we could release the handle.
    if (cancel !== release) handle();
  }

  watch();
  return () => {
    if (!cancel) return;
    const stop = cancel;
    cancel = null;
    stop();
    client = null;
    state = EMPTY;
  };
}
