import { activeProjects, canParent, type Project, type TaskProjectId } from "../shared/projects";
import { type Draft, type DraftScope, defaultStatus, type FormFields, type ItemStatus, isUnfinished, type Task } from "../shared/tasks";

/** What a new item starts with: its project, and a task (or an epic, chosen in the form) or a note. */
export interface NewTask {
  projectId: TaskProjectId;
  note?: boolean;
  status?: ItemStatus;
}

export const isTask = (target: Task | NewTask): target is Task => "id" in target;

/** An item's own draft, or the new-item draft of the project the editor was opened for: one for a task or epic, one for a note. */
export function draftScopeOf(target: Task | NewTask): DraftScope {
  if (isTask(target)) return { taskId: target.id };
  return { projectId: target.projectId, series: target.note ? "note" : "task" };
}

/** The editor's fields for the stored item, or for an empty new one. */
export function formOf(target: Task | NewTask): FormFields {
  if (isTask(target)) {
    const { kind, title, description, status, projectId, parentId } = target;
    return { kind, title, description, status, projectId, parentId };
  }
  const kind = target.note ? "note" : "task";
  return { kind, title: "", description: "", status: target.status ?? defaultStatus(kind), projectId: target.projectId, parentId: null };
}

/** Offer unfinished epics plus the current one, with local choices first. */
export function epicChoices(
  projects: readonly Project[],
  items: readonly Task[],
  projectId: TaskProjectId,
  selfId: number | null,
  parentId: number | null,
): Task[] {
  const eligible = new Set(
    activeProjects(projects)
      .filter((board) => canParent(projects, board.id, projectId))
      .map((board) => board.id),
  );
  return items
    .filter(
      (item) =>
        item.kind === "epic" &&
        item.id !== selfId &&
        eligible.has(item.projectId) &&
        ((isUnfinished(item) && item.archivedAt === null) || item.id === parentId),
    )
    .sort(
      (a, b) =>
        Number(b.projectId === projectId) - Number(a.projectId === projectId) || a.key.localeCompare(b.key, undefined, { numeric: true }),
    );
}

/** Leave a parent that hasn't loaded for the daemon to check on move. */
export function parentAfterMove(
  projects: readonly Project[],
  items: readonly Task[],
  parentId: number | null,
  destination: TaskProjectId,
): number | null {
  const epic = items.find((item) => item.id === parentId);
  return epic && !canParent(projects, epic.projectId, destination) ? null : parentId;
}

function sameFields(a: FormFields, b: FormFields): boolean {
  return (
    a.kind === b.kind &&
    a.title === b.title &&
    a.description === b.description &&
    a.status === b.status &&
    a.projectId === b.projectId &&
    a.parentId === b.parentId
  );
}

export interface Restored {
  fields: FormFields;
  /** The task's `updatedAt` the draft started from; kept while editing it further. */
  baseUpdatedAt: string | null;
  /** The task was saved since the draft was taken; Save replaces those changes, no merge. */
  taskChanged: boolean;
}

/** The draft to show instead of the stored fields; null when there is none or it matches them. */
export function restoreFrom(draft: Draft | null, target: Task | NewTask): Restored | null {
  if (!draft || sameFields(draft.fields, formOf(target))) return null;
  return {
    fields: draft.fields,
    baseUpdatedAt: draft.baseUpdatedAt,
    taskChanged: isTask(target) && draft.baseUpdatedAt !== target.updatedAt,
  };
}

/** Typing pauses this long before the draft is written. */
const DRAFT_DELAY_MS = 500;

/** Where one editor's draft goes; errors are the sink's to report. */
export interface DraftSink {
  put(fields: FormFields, baseUpdatedAt: string | null): void;
  clear(): void | Promise<void>;
}

/** Runs `run` after `ms`; the returned function cancels it. */
export type Schedule = (run: () => void, ms: number) => () => void;

export interface WriterStart {
  /** The stored fields; a draft equal to them is cleared instead of written. */
  base: FormFields;
  baseUpdatedAt: string | null;
  /** What the form shows at first: the stored fields or a restored draft. */
  current: FormFields;
}

/**
 * Keeps one editor's draft in step with its fields: writes them `DRAFT_DELAY_MS` after the last
 * edit, or clears the draft once they match the stored task again. After `finish` (Save, Delete)
 * it writes nothing more, so an unmount flush cannot bring the draft back.
 */
export class DraftWriter {
  private readonly sink: DraftSink;
  private readonly schedule: Schedule;
  private base: FormFields;
  private baseUpdatedAt: string | null;
  private current: FormFields;
  private pending: FormFields | null = null;
  private cancel: (() => void) | null = null;
  private finished = false;

  constructor(sink: DraftSink, schedule: Schedule, start: WriterStart) {
    this.sink = sink;
    this.schedule = schedule;
    this.base = start.base;
    this.baseUpdatedAt = start.baseUpdatedAt;
    this.current = start.current;
  }

  /** The form's fields after a change; equal fields are ignored. */
  edit(fields: FormFields): void {
    if (this.finished || sameFields(fields, this.current)) return;
    this.current = fields;
    this.pending = fields;
    this.cancel?.();
    this.cancel = this.schedule(() => this.flush(), DRAFT_DELAY_MS);
  }

  /** Writes a pending edit now; when the editor closes, so its last keystrokes are kept. */
  flush(): void {
    const fields = this.pending;
    this.drop();
    if (this.finished || !fields) return;
    if (sameFields(fields, this.base)) void this.sink.clear();
    else this.sink.put(fields, this.baseUpdatedAt);
  }

  /** Clears the draft, dropping a pending edit; the form keeps going. */
  discard(): void {
    if (this.finished) return;
    this.drop();
    void this.sink.clear();
  }

  /** The form now shows `base` from the store (Discard): clears the draft. */
  rebase(base: FormFields, baseUpdatedAt: string | null): void {
    this.base = base;
    this.baseUpdatedAt = baseUpdatedAt;
    this.current = base;
    this.discard();
  }

  /** The edits were saved or the task deleted: clears the draft and stops writing. */
  async finish(): Promise<void> {
    if (this.finished) return;
    this.drop();
    this.finished = true;
    await this.sink.clear();
  }

  private drop(): void {
    this.cancel?.();
    this.cancel = null;
    this.pending = null;
  }
}

/** A reopened editor must wait for an earlier save's draft clear. Other scopes stay independent. */
export class DraftSaves {
  private readonly pending = new Map<string, Promise<void>>();

  async run<T>(scope: DraftScope, save: () => Promise<T>): Promise<T> {
    const key = JSON.stringify(scope);
    const previous = this.pending.get(key);
    const result = previous ? previous.then(save) : save();
    // Only the submitter handles errors. A failed save leaves the draft available for retry.
    const settled = result.then(
      () => {},
      () => {},
    );
    this.pending.set(key, settled);
    try {
      return await result;
    } finally {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    }
  }

  async beforeLoad(scope: DraftScope): Promise<void> {
    const key = JSON.stringify(scope);
    while (this.pending.has(key)) await this.pending.get(key);
  }
}
