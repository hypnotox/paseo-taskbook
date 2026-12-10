import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  type Assignee,
  archivedTasksRpc,
  assignTaskRpc,
  type Board,
  type Boards,
  type CreateInput,
  claimTaskRpc,
  createTaskRpc,
  type Draft,
  type DraftScope,
  deleteTaskRpc,
  draftClearRpc,
  draftGetRpc,
  draftPutRpc,
  type FormFields,
  getTaskRpc,
  type ItemRef,
  type Project,
  projectsRpc,
  relatedTasksRpc,
  resolveTaskRpc,
  setBoardKeyRpc,
  type Task,
  type TaskEvent,
  taskHistoryRpc,
  type UpdatePatch,
  undoTaskRpc,
  updateTaskRpc,
  watchTasks,
} from "../shared/tasks";

/**
 * The client's copy of the board: the daemon pushes every item after each change, so the board,
 * the pills and the dialogs on every device show the same items. `tasks` holds tasks, epics and
 * notes, but no archived ones; those load on demand (`archivedTasks`, `relatedTasks`, `getTask`,
 * `resolveTask`), apart from the archived epics' keys and titles.
 */
export interface BoardState {
  status: "loading" | "ready" | "error";
  error: string | null;
  tasks: readonly Task[];
  boards: Readonly<Boards>;
  /** The archived epics of tasks in `tasks`, by key and title (`epicOf`). */
  archivedEpics: readonly ItemRef[];
  projects: readonly Project[];
}

const EMPTY: BoardState = { status: "loading", error: null, tasks: [], boards: {}, archivedEpics: [], projects: [] };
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

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The running plugin's client, for RPCs; throws while the plugin is stopped. */
export function connected(): PluginClientContext {
  if (!client) throw new Error("Task board is not running");
  return client;
}

/** Re-reads Paseo's projects, for pickers and names. */
export async function refreshProjects(): Promise<void> {
  try {
    const { projects } = await connected().rpc(projectsRpc, {});
    set({ projects });
  } catch (err) {
    console.warn(`[taskbook] reading projects failed: ${message(err)}`);
  }
}

export function createTask(input: CreateInput): Promise<Task> {
  return connected().rpc(createTaskRpc, input);
}

export function updateTask(id: number, patch: UpdatePatch): Promise<Task> {
  return connected().rpc(updateTaskRpc, { id, patch });
}

export async function deleteTask(id: number): Promise<void> {
  await connected().rpc(deleteTaskRpc, { id });
}

/** Assigns the task to a session, or unassigns it with null. */
export function assignTask(id: number, assignee: Assignee | null, takeover = false): Promise<Task> {
  return connected().rpc(assignTaskRpc, { id, assignee, takeover });
}

export function setBoardKey(projectId: string | null, key: string): Promise<Board> {
  return connected().rpc(setBoardKeyRpc, { projectId, key });
}

/** The task's history, newest first. */
export async function taskHistory(id: number): Promise<TaskEvent[]> {
  return (await connected().rpc(taskHistoryRpc, { id })).events;
}

/** Reverts the change `eventId`, which must be the task's latest undoable one. */
export function undoTask(id: number, eventId: number): Promise<Task> {
  return connected().rpc(undoTaskRpc, { id, eventId });
}

/** A page of archived items matching `query` on one board (a project id or `global`) or all (null). */
export function archivedTasks(query: string, boardId: string | null, offset: number, limit: number) {
  return connected().rpc(archivedTasksRpc, { query, boardId, offset, limit });
}

/** The archived items related to an item, which the pushed board leaves out. */
export async function relatedTasks(id: number): Promise<Task[]> {
  return (await connected().rpc(relatedTasksRpc, { id })).items;
}

/** One item, archived ones too; null when it was deleted. */
export async function getTask(id: number): Promise<Task | null> {
  return (await connected().rpc(getTaskRpc, { id })).task;
}

/** The item a key names, archived ones too; null when no item has it. */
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
    console.warn(`[taskbook] reading the draft failed: ${message(err)}`);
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
    console.warn(`[taskbook] ${what} failed: ${message(err)}`);
  }
}

export function putDraft(scope: DraftScope, fields: FormFields, baseUpdatedAt: string | null): void {
  void quietly("saving the draft", () => connected().rpc(draftPutRpc, { scope, fields, baseUpdatedAt }));
}

export function clearDraft(scope: DraftScope): void {
  void quietly("clearing the draft", () => connected().rpc(draftClearRpc, { scope }));
}

export function claimTask(rpc: PluginClientContext["rpc"], ref: string, assignee: Assignee, takeover: boolean) {
  return rpc(claimTaskRpc, { ref, assignee, takeover });
}

/** Holds the task subscription until the returned stop runs. */
export function startStore(context: PluginClientContext): () => void {
  client = context;
  const handle = context.subscribe(
    watchTasks,
    {},
    ({ tasks, boards, archivedEpics }) => set({ status: "ready", error: null, tasks, boards, archivedEpics }),
    { onClosed: ({ error }) => set({ status: "error", error: error ? error.message : "The task board closed" }) },
  );
  handle.ready.catch((err: unknown) => set({ status: "error", error: message(err) }));
  void refreshProjects();
  return () => {
    handle();
    client = null;
    state = EMPTY;
  };
}

/** The project's current name, else the name the task remembered, else its id. */
export function projectLabel(projects: readonly Project[], task: Pick<Task, "projectId" | "projectName">): string {
  if (!task.projectId) return "Global";
  return projects.find((p) => p.id === task.projectId)?.name ?? task.projectName ?? task.projectId;
}
