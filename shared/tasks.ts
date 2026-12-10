import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * What an item is. Tasks are work; an epic groups a board's tasks (one level); a note is a quick
 * idea, processed into tasks or epics later.
 */
export const KINDS = ["task", "epic", "note"] as const;
export type Kind = (typeof KINDS)[number];
export const kindSchema = z.enum(KINDS);

export const KIND_LABEL: Record<Kind, string> = { task: "Task", epic: "Epic", note: "Note" };

/** Task and epic statuses in workflow order. */
export const STATUSES = ["backlog", "todo", "in_progress", "review", "done", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

/** Note statuses: open until processed into tasks or epics, or discarded. */
export const NOTE_STATUSES = ["open", "processed", "discarded"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** Any item's status; which ones fit an item depends on its kind, see `statusesOf`. */
export type ItemStatus = Status | NoteStatus;
export const itemStatusSchema = z.enum([...STATUSES, ...NOTE_STATUSES]);

export const STATUS_LABEL: Record<ItemStatus, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  review: "Review",
  done: "Done",
  cancelled: "Cancelled",
  open: "Open",
  processed: "Processed",
  discarded: "Discarded",
};

/** The statuses an item of this kind may have, in workflow order. */
export function statusesOf(kind: Kind): readonly ItemStatus[] {
  return kind === "note" ? NOTE_STATUSES : STATUSES;
}

/** What a new item starts with when no status is given. */
export const defaultStatus = (kind: Kind): ItemStatus => (kind === "note" ? "open" : "backlog");

/** Work an agent may pick up or is doing; the agents' default listing. */
export const OPEN_STATUSES: readonly ItemStatus[] = ["backlog", "todo", "in_progress"];
/** Not finished yet: open work plus Review, which waits for the user's acceptance. */
export const UNFINISHED_STATUSES: readonly ItemStatus[] = [...OPEN_STATUSES, "review"];
/** Notes that still wait to be processed. */
export const OPEN_NOTE_STATUSES: readonly ItemStatus[] = ["open"];

/** An item still to deal with: an unfinished task or epic, or an open note. */
export const isUnfinished = (item: Pick<Task, "kind" | "status">) =>
  (item.kind === "note" ? OPEN_NOTE_STATUSES : UNFINISHED_STATUSES).includes(item.status);

/** Statuses an item ends in: the ones it is archived in after a while. */
export const FINAL_STATUSES: readonly ItemStatus[] = ["done", "cancelled", "processed", "discarded"];
export const isFinal = (item: Pick<Task, "status">) => FINAL_STATUSES.includes(item.status);

/** The board key of global items until the user renames it. */
export const GLOBAL_BOARD = "global";
export const DEFAULT_GLOBAL_KEY = "T";

/**
 * Each board numbers tasks and epics in one series (`HL-12`) and notes in another (`HL-n3`), so a
 * kind change between task and epic keeps the key, and a note never becomes one.
 */
export const SERIES = ["task", "note"] as const;
export type Series = (typeof SERIES)[number];
export const seriesSchema = z.enum(SERIES);
export const seriesOf = (kind: Kind): Series => (kind === "note" ? "note" : "task");

/** The session an item is assigned to. */
export const assigneeSchema = z.object({
  agentId: z.string(),
  /** The session's title when it was assigned; clients show the live title when they know it. */
  title: z.string().nullable(),
});
export type Assignee = z.infer<typeof assigneeSchema>;

const itemId = z.number().int().positive();

/** Who made a change: the user in an app, an agent session, or the plugin itself (archive, handoff). */
export const actorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("system") }),
  z.object({ kind: z.literal("agent"), agentId: z.string(), title: z.string().nullable() }),
]);
export type Actor = z.infer<typeof actorSchema>;
export const USER: Actor = { kind: "user" };
export const SYSTEM: Actor = { kind: "system" };

/**
 * A file attached to an item. The daemon keeps it in the attachments folder under the item's
 * internal id, so a move or a key rename leaves it in place. Agents get its path from `task_read`.
 */
export const attachmentSchema = z.object({
  /** Never reused; starts the stored file's name. */
  id: itemId,
  /** The name it was added under; an image the app shrank ends in `.webp` or `.jpg`. */
  name: z.string(),
  mime: z.string(),
  /** Bytes. */
  size: z.number().int().nonnegative(),
  sha256: z.string(),
  addedBy: actorSchema,
  addedAt: z.string(),
  /** A small preview was stored with it. Images without one are previewed from the file when it is small. */
  thumbnail: z.boolean(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

/** One item on the board: a task, an epic or a note (`kind`). */
export const taskSchema = z.object({
  /** Internal and stable: survives moves and key renames. Never shown. */
  id: itemId,
  kind: kindSchema,
  /** Shown id, `<board key>-<number>` such as `HL-12`, or `HL-n3` for a note. */
  key: z.string(),
  /** Number within its board and series; never reused there. */
  number: z.number().int().positive(),
  /** The boards and numbers the item had before moves; they still find it under any of the board's keys. */
  formerPlaces: z.array(z.object({ boardId: z.string(), number: z.number().int().positive() })),
  /** `formerPlaces` under the boards' current keys, for showing and searching. */
  formerKeys: z.array(z.string()),
  title: z.string(),
  description: z.string(),
  status: itemStatusSchema,
  /** Paseo project id (`prj_…`); null for a global item. */
  projectId: z.string().nullable(),
  /** The project's name when the item was last saved, for projects Paseo no longer lists. */
  projectName: z.string().nullable(),
  /** A task's epic, on the same board; null for epics, notes and tasks without one. */
  parentId: itemId.nullable(),
  /** A note's links to the tasks and epics it was processed into, oldest first; empty for others. */
  produced: z.array(itemId),
  assignee: assigneeSchema.nullable(),
  /**
   * The session that held the item when it was archived. A session that continues it
   * (paseo-continuity's handoff) takes the item over from here.
   */
  releasedFrom: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Files attached to the item, oldest first. Adding or removing one leaves `updatedAt` alone. */
  attachments: z.array(attachmentSchema),
  /**
   * When the plugin archived the item, which is then in a final status (`isFinal`) and left out of
   * the board's normal views and the pushed snapshot. Null while it is on the board.
   */
  archivedAt: z.string().nullable(),
  /** An epic's progress over all its tasks, archived ones too (`progressOf`); null for tasks and notes. */
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable(),
});
export type Task = z.infer<typeof taskSchema>;

/** An item named by key and title only, for showing it where the item itself is not loaded. */
export const itemRefSchema = z.object({ id: itemId, key: z.string(), title: z.string() });
export type ItemRef = z.infer<typeof itemRefSchema>;
export const refOf = ({ id, key, title }: Pick<Task, "id" | "key" | "title">): ItemRef => ({ id, key, title });

/** The key and counters of one project's items, or of the global items. */
export const boardSchema = z.object({
  key: z.string(),
  /** Keys this board had before a rename; reserved, and they still find its items. */
  formerKeys: z.array(z.string()),
  /** The next task or epic number. */
  next: z.number().int().positive(),
  /** The next note number. */
  nextNote: z.number().int().positive(),
});
export type Board = z.infer<typeof boardSchema>;
/** Boards by project id, and `global`. */
export type Boards = Record<string, Board>;

/**
 * What a history event did. `created` and `migrated` start an item's history; `migrated` marks an
 * item imported from the `tasks.json` of versions before SQLite and is no longer written. `undone`
 * reverts an earlier event; `attached` and `detached` add or remove a file, which Undo skips;
 * `archived` is the plugin archiving a finished item. The others are changes Undo can revert, and
 * so is `archived`, which brings the item back.
 */
export const EVENT_TYPES = [
  "created",
  "migrated",
  "updated",
  "assigned",
  "claimed",
  "released",
  "inherited",
  "undone",
  "attached",
  "detached",
  "archived",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
/**
 * Changes Undo can revert. Not `released`: it follows a session's archiving, and undoing it would
 * hand the item back to an archived session, or stand in front of an `archived` event to undo.
 */
export const UNDOABLE_EVENTS: readonly EventType[] = ["updated", "assigned", "claimed", "inherited", "archived"];

const change = <T extends z.ZodType>(value: T) => z.object({ old: value, new: value });
/**
 * The fields an event changed, with their values before and after. A move changes projectId and
 * number. `tags` appears only in events from before tags were dropped: it is shown, never undone.
 */
export const changesSchema = z
  .object({
    kind: change(kindSchema),
    title: change(z.string()),
    description: change(z.string()),
    status: change(itemStatusSchema),
    parentId: change(itemId.nullable()),
    produced: change(z.array(itemId)),
    tags: change(z.array(z.string())),
    projectId: change(z.string().nullable()),
    projectName: change(z.string().nullable()),
    number: change(z.number().int().positive()),
    assignee: change(assigneeSchema.nullable()),
    releasedFrom: change(z.string().nullable()),
    /** The file an `attached` event added (old null) or a `detached` event removed (new null). */
    attachment: change(z.object({ id: itemId, name: z.string() }).nullable()),
    /** Set by an `archived` event; back to null when a status change or an undo brings the item back. */
    archivedAt: change(z.string().nullable()),
  })
  .partial();
export type Changes = z.infer<typeof changesSchema>;
export type ChangedField = keyof Changes;

export const taskEventSchema = z.object({
  id: itemId,
  taskId: itemId,
  at: z.string(),
  actor: actorSchema,
  type: z.enum(EVENT_TYPES),
  changes: changesSchema,
  /** The event an `undone` event reverted. */
  undoes: itemId.nullable(),
  /** True for the one event Undo reverts now: the latest undoable change not undone yet. */
  undoable: z.boolean(),
});
export type TaskEvent = z.infer<typeof taskEventSchema>;

export const projectSchema = z.object({ id: z.string(), name: z.string(), rootPath: z.string() });
export type Project = z.infer<typeof projectSchema>;

const fields = {
  title: z.string().trim().min(1, "An item needs a title"),
  description: z.string(),
  status: itemStatusSchema,
  projectId: z.string().nullable(),
  parentId: itemId.nullable(),
};

/** A new item; the status defaults by kind (`defaultStatus`). */
export const createInput = z.object({
  kind: kindSchema.default("task"),
  title: fields.title,
  description: fields.description.default(""),
  status: fields.status.optional(),
  projectId: fields.projectId.default(null),
  parentId: fields.parentId.default(null),
});
export type CreateInput = z.input<typeof createInput>;

export const updatePatch = z.object({
  /** Between task and epic only; a note stays a note. */
  kind: kindSchema.optional(),
  title: fields.title.optional(),
  description: fields.description.optional(),
  status: fields.status.optional(),
  projectId: fields.projectId.optional(),
  /** The epic; null removes it. A move to another board removes it unless a new one is given. */
  parentId: fields.parentId.optional(),
  /** A note's whole list of linked items; replaces the old list. */
  produced: z.array(itemId).optional(),
});
export type UpdatePatch = z.input<typeof updatePatch>;

export const createTaskRpc = defineRpc({
  name: "taskbook.create",
  input: createInput,
  output: taskSchema,
});

export const updateTaskRpc = defineRpc({
  name: "taskbook.update",
  input: z.object({ id: z.number().int(), patch: updatePatch }),
  output: taskSchema,
});

export const deleteTaskRpc = defineRpc({
  name: "taskbook.delete",
  input: z.object({ id: z.number().int() }),
  output: z.object({ deleted: z.boolean() }),
});

/** Assigns an item to a session, or unassigns it with `assignee: null`. */
export const assignTaskRpc = defineRpc({
  name: "taskbook.assign",
  input: z.object({ id: z.number().int(), assignee: assigneeSchema.nullable(), takeover: z.boolean().default(false) }),
  output: taskSchema,
});

/** Renames the key of a project's board (`projectId: null` for global items). */
export const setBoardKeyRpc = defineRpc({
  name: "taskbook.set-board-key",
  input: z.object({ projectId: z.string().nullable(), key: z.string() }),
  output: boardSchema,
});

/**
 * `/ptask <key>`: assigns the item to the session and sets a task or epic in progress, in one
 * write. Fails without changing anything when the key is unknown, or when another session holds
 * the item and `takeover` is false.
 */
export const claimTaskRpc = defineRpc({
  name: "taskbook.claim",
  input: z.object({ ref: z.string(), assignee: assigneeSchema, takeover: z.boolean().default(false) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), task: taskSchema }),
    z.object({ ok: z.literal(false), reason: z.enum(["unknown", "held"]), message: z.string() }),
  ]),
});

/** An item's history, newest first. */
export const taskHistoryRpc = defineRpc({
  name: "taskbook.history",
  input: z.object({ id: z.number().int() }),
  output: z.object({ events: z.array(taskEventSchema) }),
});

/**
 * Reverts the item's latest undoable change by applying its old values as a new change. `eventId`
 * is the event the user saw as undoable; it fails when that is no longer the one Undo would revert.
 */
export const undoTaskRpc = defineRpc({
  name: "taskbook.undo",
  input: z.object({ id: z.number().int(), eventId: z.number().int() }),
  output: taskSchema,
});

/** Paseo's projects, for pickers and names. */
export const projectsRpc = defineRpc({
  name: "taskbook.projects",
  input: z.object({}),
  output: z.object({ projects: z.array(projectSchema) }),
});

/**
 * A page of archived items, newest archived first, and how many match in all; plus every project
 * with archived items, whatever the query and board, for the Archived view's project chips.
 */
export const archivedTasksRpc = defineRpc({
  name: "taskbook.archived",
  input: z.object({
    /** Words that must all occur in the key, title or description, as on the board (`matchesText`). */
    query: z.string().default(""),
    /** One board: a project id or `global`; null for every board. */
    boardId: z.string().nullable().default(null),
    offset: z.number().int().nonnegative().default(0),
    /** The board reloads every page it shows at once, so this allows many. */
    limit: z.number().int().positive().max(2000).default(50),
  }),
  output: z.object({
    items: z.array(taskSchema),
    total: z.number().int().nonnegative(),
    /** By id, with the project name its newest archived item remembered; global items have none. */
    projects: z.array(z.object({ id: z.string(), name: z.string().nullable() })),
  }),
});

/**
 * The archived items an item refers to or that refer to it: its epic, an epic's tasks, a note's
 * produced items, its source notes, and items its history names. The snapshot leaves them out, so
 * the editor asks for them to show their keys.
 */
export const relatedTasksRpc = defineRpc({
  name: "taskbook.related",
  input: z.object({ id: z.number().int() }),
  output: z.object({ items: z.array(taskSchema) }),
});

/** One item by id, archived ones too; null when it was deleted. */
export const getTaskRpc = defineRpc({
  name: "taskbook.get",
  input: z.object({ id: z.number().int() }),
  output: z.object({ task: taskSchema.nullable() }),
});

/** The item a key names now or named before (`resolveKey`), archived ones too; null when none. */
export const resolveTaskRpc = defineRpc({
  name: "taskbook.resolve",
  input: z.object({ ref: z.string() }),
  output: z.object({ task: taskSchema.nullable() }),
});

/**
 * Every board and every item except archived ones, sent on subscribe and again after each change.
 * `archivedEpics` names the archived epics that tasks on the board still belong to, so their rows
 * and tickets can show them.
 */
export const watchTasks = defineSubscription({
  name: "taskbook.watch",
  input: z.object({}),
  event: z.object({
    tasks: z.array(taskSchema),
    boards: z.record(z.string(), boardSchema),
    archivedEpics: z.array(itemRefSchema),
  }),
});

/**
 * The editor's fields as typed, before Save. Drafts saved before kinds existed lack `kind` and
 * `parentId` and carry a `tagsText`, which parsing drops.
 */
export const formFieldsSchema = z.object({
  kind: kindSchema.default("task"),
  title: z.string(),
  description: z.string(),
  status: itemStatusSchema,
  projectId: z.string().nullable(),
  parentId: itemId.nullable().default(null),
});
export type FormFields = z.infer<typeof formFieldsSchema>;

/**
 * Whose draft: an existing item's, or the new item of a board (a project id or `global`): one
 * for a new task or epic (series `task`) and one for a new note.
 */
export const draftScopeSchema = z.union([
  z.object({ taskId: itemId }),
  z.object({ boardId: z.string().min(1), series: seriesSchema.default("task") }),
]);
export type DraftScope = z.infer<typeof draftScopeSchema>;

/**
 * Unsaved editor text, kept by the daemon so a plugin reload or an app restart loses nothing. One
 * per item and per board's new item, shared by every app. Not an item change: no history, no push.
 */
export const draftSchema = z.object({
  fields: formFieldsSchema,
  /** The item's `updatedAt` the edits started from; null for a new item. */
  baseUpdatedAt: z.string().nullable(),
  savedAt: z.string(),
});
export type Draft = z.infer<typeof draftSchema>;

export const draftGetRpc = defineRpc({
  name: "taskbook.draft.get",
  input: z.object({ scope: draftScopeSchema }),
  output: z.object({ draft: draftSchema.nullable() }),
});

export const draftPutRpc = defineRpc({
  name: "taskbook.draft.put",
  input: z.object({ scope: draftScopeSchema, fields: formFieldsSchema, baseUpdatedAt: z.string().nullable() }),
  output: z.object({}),
});

export const draftClearRpc = defineRpc({
  name: "taskbook.draft.clear",
  input: z.object({ scope: draftScopeSchema }),
  output: z.object({}),
});

/** The board an item with this project belongs to. */
export const boardIdOf = (projectId: string | null) => projectId ?? GLOBAL_BOARD;

/** Upper-case letters and digits, starting with a letter, at most 10 long. */
export const KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;

/** A board key as typed for a rename, upper-cased; null when it is not a valid key. */
export function cleanKey(text: string): string | null {
  const key = text.trim().toUpperCase();
  return KEY_PATTERN.test(key) ? key : null;
}

/** `HL-12` for a task or epic, `HL-n3` for a note. */
export function formatKey(boardKey: string, series: Series, number: number): string {
  return `${boardKey}-${series === "note" ? "n" : ""}${number}`;
}

export interface ParsedKey {
  /** The board key, upper-case as typed. */
  key: string;
  series: Series;
  number: number;
}

/**
 * `HL-12`, `HL-n3` or `HL-N3`, optionally after `#`. The board key is matched as typed, so it must
 * be upper-case: `hl-12` is not a key. Null when the text is not a key.
 */
export function parseKey(text: string): ParsedKey | null {
  const match = /^#?([A-Z][A-Z0-9]{0,9})-([nN]?)(\d{1,7})$/.exec(text.trim());
  if (!match) return null;
  return { key: match[1], series: match[2] ? "note" : "task", number: Number(match[3]) };
}

/**
 * The item a key names now or named before a move or key rename. The board is found by its
 * current or a former key; keys are never shared between boards, so at most one board matches.
 */
export function resolveKey(items: readonly Task[], boards: Readonly<Boards>, ref: string): Task | null {
  const parsed = parseKey(ref);
  if (!parsed) return null;
  const match = Object.entries(boards).find(([, board]) => board.key === parsed.key || board.formerKeys.includes(parsed.key));
  if (!match) return null;
  const [boardId] = match;
  const inSeries = items.filter((item) => seriesOf(item.kind) === parsed.series);
  const here = (item: Task) => boardIdOf(item.projectId) === boardId && item.number === parsed.number;
  const before = (item: Task) => item.formerPlaces.some((p) => p.boardId === boardId && p.number === parsed.number);
  return inSeries.find(here) ?? inSeries.find(before) ?? null;
}

/**
 * A key suggestion from a project name: the initials of a multi-word name (`paseo-continuity` →
 * `PC`), else its first three letters (`webshop` → `WEB`); a digit is added when that is taken.
 */
export function suggestKey(name: string, taken: ReadonlySet<string>): string {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const letters = words.length >= 2 ? words.map((w) => w[0]).join("") : (words[0] ?? "");
  let base = letters.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, words.length >= 2 ? 4 : 3);
  if (!/^[A-Z]/.test(base)) base = `P${base}`.slice(0, 4);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 9)}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** True when every whitespace-separated term occurs in the key, former keys, title or description, ignoring case. */
export function matchesText(task: Task, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = `${task.key}\n${task.formerKeys.join(" ")}\n${task.title}\n${task.description}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** Newest change first. */
export function byRecent(a: Task, b: Task): number {
  return b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id;
}

/** An epic's tasks, in any status. */
export const childrenOf = (epic: Pick<Task, "id">, items: readonly Task[]) => items.filter((item) => item.parentId === epic.id);

/**
 * An epic's progress: its done tasks out of all its tasks except cancelled ones. `items` must hold
 * the archived tasks too; clients, which lack them, read `Task.progress` instead.
 */
export function progressOf(epic: Pick<Task, "id">, items: readonly Task[]): { done: number; total: number } {
  const counted = childrenOf(epic, items).filter((item) => item.status !== "cancelled");
  return { done: counted.filter((item) => item.status === "done").length, total: counted.length };
}

/**
 * A task's epic: from the board's items, else from the archived epics the push names
 * (`watchTasks`); null for a task without one, and for epics and notes.
 */
export function epicOf(task: Pick<Task, "parentId">, items: readonly Task[], archivedEpics: readonly ItemRef[]): ItemRef | null {
  if (task.parentId === null) return null;
  const onBoard = items.find((item) => item.id === task.parentId);
  return onBoard ? refOf(onBoard) : (archivedEpics.find((epic) => epic.id === task.parentId) ?? null);
}

/** The notes that link to an item as one they produced. */
export const sourcesOf = (item: Pick<Task, "id">, items: readonly Task[]) => items.filter((note) => note.produced.includes(item.id));

/**
 * One item's ticket as agents get it, from `/ptask` and from an item attached in the composer: key,
 * title, kind, status, project, a task's epic, the description and the attached files. Everything
 * an agent should see about the item itself belongs here. Attachments are named only: their
 * absolute paths depend on the daemon's data folder, which the apps do not know, so `task_read`
 * gives them.
 */
export function ticketText(task: Task, projectName: string, epic: ItemRef | null = null): string {
  const lines = [
    `# ${task.key}: ${task.title}`,
    `${KIND_LABEL[task.kind]} · ${STATUS_LABEL[task.status]} · Project: ${projectName}${epic ? ` · Epic: ${epic.key} (${epic.title})` : ""}`,
    "",
    task.description.trim() || "(no description)",
  ];
  if (task.attachments.length > 0) {
    lines.push(
      "",
      `Attached files (task_read ${task.key} gives their paths; read them with your file tools):`,
      ...task.attachments.map((attachment) => `- ${attachment.name} (${attachment.mime})`),
    );
  }
  return lines.join("\n");
}

/** The project a ticket names: the name the item was last saved with, or `global`. */
export const ticketProject = (task: Pick<Task, "projectId" | "projectName">): string =>
  task.projectId ? (task.projectName ?? task.projectId) : "global";

/** How "ticket", "epic" or "note" reads in a prompt's first line. */
const ticketNoun = (task: Pick<Task, "kind">) => (task.kind === "task" ? "ticket" : task.kind);

/**
 * What a session does with an item handed to it, the same from `/ptask` and from an attachment.
 * Run, for tasks and epics: work on it. Ingest, for notes: process the note to the end.
 */
function ticketSteps(task: Task): string[] {
  if (task.kind === "note") {
    return [
      "## Ingest it",
      "A note is an idea the user wrote down quickly. Ingesting it means processing it to the end: orient yourself, then discuss it with the user as far as needed to know what should come of it. Do not implement anything.",
      `Create the tasks or epics it calls for with task_create, then set ${task.key} to processed with task_update, passing their keys in produced. If nothing should come of it, set it to discarded once the user agrees.`,
    ];
  }
  return [
    "## Run it",
    "Orient yourself first. If anything is unclear or you have questions, ask before starting; otherwise start or continue the work.",
    `Keep ${task.key} current with task_update, for example as a Markdown checklist (- [ ] step) in its description.`,
    `When the work is done, re-read ${task.key} with task_read, then set its status to review. The user accepts it and sets done.`,
  ];
}

/** The prompt `/ptask` sends after the app took the item: the whole ticket and its steps. */
export function ticketPrompt(task: Task, projectName: string, extra: string, epic: ItemRef | null = null): string {
  const lines = [
    task.kind === "note"
      ? `You are now assigned note ${task.key} from the user's Paseo task board, to ingest it.`
      : `You are now assigned ${ticketNoun(task)} ${task.key} from the user's Paseo task board; it is set to In progress.`,
    "",
    ticketText(task, projectName, epic),
  ];
  if (extra.trim()) lines.push("", "## From the user", extra.trim());
  lines.push("", ...ticketSteps(task));
  return lines.join("\n");
}

/**
 * The text of an item attached in the composer. Paseo sends it to the agent as it is and tells the
 * plugin nothing, so the agent takes the item itself. The ticket is a copy from when it was
 * attached, which can be well before the message is sent.
 */
export function attachedTicket(task: Task, projectName: string, epic: ItemRef | null = null): string {
  const take =
    task.kind === "note"
      ? `First take it: task_update ${task.key} with assign "me"; leave its status open.`
      : `First take it: task_update ${task.key} with assign "me" and status in_progress.`;
  return [
    `The user attached ${ticketNoun(task)} ${task.key} from their Paseo task board to this message, to ${task.kind === "note" ? "ingest" : "run"} it.`,
    "If the user's message says otherwise (e.g. only discuss it, or don't take it), follow the message.",
    `${take} If another session holds it, the update fails: do not take it over; tell the user and wait for their answer. The ticket below is a copy from when it was attached; if task_read shows the item finished meanwhile, leave it as it is and tell the user.`,
    "",
    ticketText(task, projectName, epic),
    "",
    ...ticketSteps(task),
  ].join("\n");
}

const quoted = (text: string) => `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;
const tagList = (tags: readonly string[]) => (tags.length > 0 ? tags.join(", ") : "none");
const placeName = (projectId: string | null, projectName: string | null | undefined) =>
  projectId ? (projectName ?? projectId) : "Global";

/** An item's current key by id; null for a deleted one. */
export type KeyOf = (id: number) => string | null;
const keyText = (keyOf: KeyOf, id: number) => keyOf(id) ?? "a deleted item";

/** What an event did, in one line: `status Todo → Review, assigned to Fix the pill`. */
export function describeEvent(event: TaskEvent, keyOf: KeyOf): string {
  if (event.type === "created") return "created";
  if (event.type === "migrated") return "imported from tasks.json";
  if (event.type === "released") return "released: its session was archived";
  const { changes } = event;
  if (event.type === "attached") return `attached ${changes.attachment?.new?.name ?? "a file"}`;
  if (event.type === "detached") return `removed attachment ${changes.attachment?.old?.name ?? "a file"}`;
  if (event.type === "archived") return "archived";
  const parts: string[] = [];
  if (changes.kind) parts.push(`${KIND_LABEL[changes.kind.old].toLowerCase()} → ${KIND_LABEL[changes.kind.new].toLowerCase()}`);
  if (changes.title) parts.push(`title ${quoted(changes.title.old)} → ${quoted(changes.title.new)}`);
  if (changes.description) parts.push("description edited");
  if (changes.status) parts.push(`status ${STATUS_LABEL[changes.status.old]} → ${STATUS_LABEL[changes.status.new]}`);
  if (changes.tags) parts.push(`tags ${tagList(changes.tags.old)} → ${tagList(changes.tags.new)}`);
  if (changes.projectId) {
    const from = placeName(changes.projectId.old, changes.projectName?.old);
    const to = placeName(changes.projectId.new, changes.projectName?.new);
    parts.push(`moved from ${from} to ${to}`);
  } else if (changes.projectName) {
    parts.push(`project name ${changes.projectName.old ?? "none"} → ${changes.projectName.new ?? "none"}`);
  }
  if (changes.parentId) {
    const { old, new: next } = changes.parentId;
    if (next === null && old !== null) parts.push(`removed from epic ${keyText(keyOf, old)}`);
    else if (next !== null) parts.push(`epic ${old === null ? "" : `${keyText(keyOf, old)} → `}${keyText(keyOf, next)}`);
  }
  if (changes.produced) {
    const added = changes.produced.new.filter((id) => !changes.produced?.old.includes(id));
    const removed = changes.produced.old.filter((id) => !changes.produced?.new.includes(id));
    if (added.length > 0) parts.push(`linked ${added.map((id) => keyText(keyOf, id)).join(", ")}`);
    if (removed.length > 0) parts.push(`unlinked ${removed.map((id) => keyText(keyOf, id)).join(", ")}`);
  }
  if (changes.assignee) {
    const to = changes.assignee.new;
    parts.push(to ? `assigned to ${to.title ?? to.agentId}` : "unassigned");
  }
  if (changes.archivedAt) parts.push(changes.archivedAt.new === null ? "unarchived" : "archived");
  const what = parts.join(", ") || "no change";
  if (event.type === "claimed") return `/ptask: ${what}`;
  if (event.type === "inherited") return `handoff: ${what}`;
  if (event.type === "undone") return `undo: ${what}`;
  return what;
}

/** The ids' current keys, from a list of items. */
export const keyLookup =
  (items: readonly Task[]): KeyOf =>
  (id) =>
    items.find((item) => item.id === id)?.key ?? null;

/** Who made a change, for history lines. */
export function actorLabel(actor: Actor): string {
  if (actor.kind === "user") return "user";
  if (actor.kind === "system") return "Paseo";
  return actor.title ?? actor.agentId;
}
