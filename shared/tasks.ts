import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  boardKindSchema,
  type Project,
  paseoProjectIdSchema,
  paseoProjectSchema,
  projectSchema,
  sessionAccessSchema,
  type TaskProjectId,
  taskProjectIdSchema,
} from "./projects.js";

/**
 * What an item is. Tasks are work; an epic groups eligible tasks (one level); a note is a quick
 * idea, processed into tasks or epics later.
 */
const KINDS = ["task", "epic", "note"] as const;
export type Kind = (typeof KINDS)[number];
export const kindSchema = z.enum(KINDS);

export const KIND_LABEL: Record<Kind, string> = { task: "Task", epic: "Epic", note: "Note" };

/** Task and epic statuses in workflow order. */
export const STATUSES = ["backlog", "todo", "in_progress", "review", "done", "cancelled"] as const;
type Status = (typeof STATUSES)[number];

/** Note statuses: open until processed into tasks or epics, or discarded. */
export const NOTE_STATUSES = ["open", "processed", "discarded"] as const;
type NoteStatus = (typeof NOTE_STATUSES)[number];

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

/** Statuses an item ends in: the ones the plugin archives it in after a while. */
const FINAL_STATUSES: readonly ItemStatus[] = ["done", "cancelled", "processed", "discarded"];
export const isFinal = (item: Pick<Task, "status">) => FINAL_STATUSES.includes(item.status);

/**
 * Each project numbers tasks and epics in one series (`HL-12`) and notes in another (`HL-n3`), so a
 * kind change between task and epic keeps the key, and a note never becomes one.
 */
const SERIES = ["task", "note"] as const;
export type Series = (typeof SERIES)[number];
const seriesSchema = z.enum(SERIES);
export const seriesOf = (kind: Kind): Series => (kind === "note" ? "note" : "task");

/** The session an item is assigned to. */
const assigneeSchema = z.object({
  agentId: z.string(),
  /** The session's title when it was assigned; clients show the live title when they know it. */
  title: z.string().nullable(),
});
export type Assignee = z.infer<typeof assigneeSchema>;

const itemId = z.number().int().positive();

/** Who made a change: the user in an app, an agent session, or the plugin itself (archive, handoff). */
const actorSchema = z.discriminatedUnion("kind", [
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
const taskSchema = z.object({
  /** Internal and stable: survives moves and key renames. Never shown. */
  id: itemId,
  kind: kindSchema,
  /** Shown id, `<project key>-<number>` such as `HL-12`, or `HL-n3` for a note. */
  key: z.string(),
  /** Number within its project and series; never reused there. */
  number: z.number().int().positive(),
  /** The projects and numbers the item had before moves; they still find it under any of the project's keys. */
  formerPlaces: z.array(z.object({ projectId: taskProjectIdSchema, number: z.number().int().positive() })),
  /** `formerPlaces` under the projects' current keys, for showing and searching. */
  formerKeys: z.array(z.string()),
  title: z.string(),
  description: z.string(),
  status: itemStatusSchema,
  /** The task project the item belongs to; every item has one. */
  projectId: taskProjectIdSchema,
  /** That project's name when the item was read; not stored with the item. */
  projectName: z.string(),
  /** A task’s local or associated meta board epic, null for epics, notes and tasks without one. */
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
   * When the item was archived: by the plugin once it sat in a final status (`isFinal`), or by the
   * user in any status. It is then left out of the board's normal views and the pushed snapshot,
   * and read-only until the user restores it. Null while it is on the board.
   */
  archivedAt: z.string().nullable(),
  /** An epic's progress over its tasks, archived ones too (`progressOf`); null for tasks and notes. */
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable(),
});
export type Task = z.infer<typeof taskSchema>;

/** An item named by key and title only, for showing it where the item itself is not loaded. */
const itemRefSchema = z.object({ id: itemId, key: z.string(), title: z.string() });
export type ItemRef = z.infer<typeof itemRefSchema>;
export const refOf = ({ id, key, title }: Pick<Task, "id" | "key" | "title">): ItemRef => ({ id, key, title });

/**
 * What a history event did. `created` and `migrated` start an item's history; `migrated` marks an
 * item imported from the `tasks.json` of versions before SQLite and is no longer written. `undone`
 * reverted an earlier event in versions that had Undo: it is read and shown, never written.
 * `attached` and `detached` add or remove a file; `archived` is the plugin archiving a finished
 * item or the user archiving any item, which also releases it, and `restored` the user bringing
 * an archived item back with its status unchanged.
 * `released` is an item let go when its session was archived, which the session continuing it can
 * take back (`releasedFrom`), or when its project was archived, which nobody can. `revoked` is an
 * item released because it fell outside its holder's access: the access was narrowed, the item
 * moved, the holder's folder got another project or none, or Paseo no longer knows the holder.
 * Nobody inherits it either.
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
  "restored",
  "revoked",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const change = <T extends z.ZodType>(value: T) => z.object({ old: value, new: value });
/**
 * The fields an event changed, with their values before and after. A move changes projectId and
 * number and records both projects' names. `tags` appears only in events from before tags were
 * dropped. `projectId` is history that nothing resolves: events from before task projects hold a
 * Paseo project id there, or null for the global board of that time, and `projectName` could be
 * null or change on its own.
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
    /**
     * Set by an `archived` event and back to null by a `restored` one. Events from versions where a
     * status change or `/ptask` took an item out of the archive hold the null in an `updated` or
     * `claimed` event.
     */
    archivedAt: change(z.string().nullable()),
  })
  .partial();
export type Changes = z.infer<typeof changesSchema>;

const taskEventSchema = z.object({
  id: itemId,
  taskId: itemId,
  at: z.string(),
  actor: actorSchema,
  type: z.enum(EVENT_TYPES),
  changes: changesSchema,
});
export type TaskEvent = z.infer<typeof taskEventSchema>;

const fields = {
  title: z.string().trim().min(1, "An item needs a title"),
  description: z.string(),
  status: itemStatusSchema,
  projectId: taskProjectIdSchema,
  parentId: itemId.nullable(),
};

/** A new item in an existing project; the status defaults by kind (`defaultStatus`). */
export const createInput = z.object({
  kind: kindSchema.default("task"),
  title: fields.title,
  description: fields.description.default(""),
  status: fields.status.optional(),
  projectId: fields.projectId,
  parentId: fields.parentId.default(null),
});
export type CreateInput = z.input<typeof createInput>;

export const updatePatch = z.object({
  /** Between task and epic only; a note stays a note. */
  kind: kindSchema.optional(),
  title: fields.title.optional(),
  description: fields.description.optional(),
  status: fields.status.optional(),
  /** Moves the item to this existing project. */
  projectId: fields.projectId.optional(),
  /** The epic; null removes it. A move retains it when eligible. */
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

/**
 * An item released for lost access by a change from the apps, or one a preview says the change
 * would release: its key and title, and the session that held it.
 */
const releasedItemSchema = z.object({ key: z.string(), title: z.string(), assignee: assigneeSchema });
export type ReleasedItem = z.infer<typeof releasedItemSchema>;

/** A held item as a release names it; null for an item nobody holds, which no release takes. */
export const releasedItem = ({ key, title, assignee }: Pick<Task, "key" | "title" | "assignee">): ReleasedItem | null =>
  assignee ? { key, title, assignee } : null;

/**
 * What a change from the apps that can release items answers besides its result: the items it
 * released for lost access, and the sessions, by title or agent id, whose agents could not be told.
 * The change stands either way.
 */
const releaseOutcome = { released: z.array(releasedItemSchema), untold: z.array(z.string()) };

/** A change to an item from the apps, and what it released for lost access (see `releaseOutcome`). */
const itemChange = z.object({ task: taskSchema, ...releaseOutcome });
export type ItemChange = z.infer<typeof itemChange>;

/**
 * Changes an item. A move of an item a session holds to a project outside that session's access
 * releases it in the same write and tells its agent. Throws, changing nothing, when Paseo cannot say
 * where that session is.
 */
export const updateTaskRpc = defineRpc({
  name: "taskbook.update",
  input: z.object({ id: z.number().int(), patch: updatePatch }),
  output: itemChange,
});

const bulkAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), status: itemStatusSchema }),
  z.object({ type: z.literal("archive") }),
]);
export type BulkAction = z.infer<typeof bulkAction>;

/** One board selection, applied in full or rolled back. Counts only items that changed. */
export const bulkTasksRpc = defineRpc({
  name: "taskbook.bulk",
  input: z.object({ ids: z.array(itemId).min(1), action: bulkAction }),
  output: z.object({ changed: z.number().int().nonnegative() }),
});

export const deleteTaskRpc = defineRpc({
  name: "taskbook.delete",
  input: z.object({ id: z.number().int() }),
  output: z.object({ deleted: z.boolean() }),
});

/**
 * Assigns an item to a session, or unassigns it with `assignee: null`. Fails for an item outside
 * the receiving session's access, naming the project it lacks, and for a session Paseo does not know.
 */
export const assignTaskRpc = defineRpc({
  name: "taskbook.assign",
  input: z.object({ id: z.number().int(), assignee: assigneeSchema.nullable(), takeover: z.boolean().default(false) }),
  output: taskSchema,
});

const newProject = z.object({
  kind: boardKindSchema.optional(),
  name: z.string(),
  /** Without one, a key is suggested from the name (`suggestKey`). */
  key: z.string().optional(),
  /** Required for a project board, optional for a meta board. */
  paseoProjectId: paseoProjectIdSchema.optional(),
});
export type NewProject = z.input<typeof newProject>;

/** A change to a project from the apps, and what it released for lost access (see `releaseOutcome`). */
const detachedSchema = z.array(z.object({ key: z.string(), epic: z.string() }));
export type DetachedTask = z.infer<typeof detachedSchema>[number];
const projectChange = z.object({ project: projectSchema, detached: detachedSchema.optional(), ...releaseOutcome });
export type ProjectChange = z.infer<typeof projectChange>;

/**
 * A new project, linked to a Paseo project when one is named: both or neither. Fails for a name
 * that is empty, reserved or taken (`nameProblem`), and for a key that is invalid or taken. A link
 * releases what falls outside the access of the sessions it gives another own project, as
 * `linkProjectRpc` does.
 */
export const createProjectRpc = defineRpc({
  name: "taskbook.project.create",
  input: newProject,
  output: projectChange,
});

export const renameProjectRpc = defineRpc({
  name: "taskbook.project.rename",
  input: z.object({ id: taskProjectIdSchema, name: z.string() }),
  output: projectSchema,
});

/** Changes a project's key; the old key stays reserved and keeps finding its items. */
export const setProjectKeyRpc = defineRpc({
  name: "taskbook.project.set-key",
  input: z.object({ id: taskProjectIdSchema, key: z.string() }),
  output: projectSchema,
});

/**
 * Add a meta membership or replace a project board's folder. Send the previewed detachments
 * so the daemon can reject newly affected relationships before releasing assignments.
 */
export const linkProjectRpc = defineRpc({
  name: "taskbook.project.link",
  input: z.object({ id: taskProjectIdSchema, paseoProjectId: paseoProjectIdSchema, detached: detachedSchema.optional() }),
  output: projectChange,
});

/** Choose a linked meta board for creation, or null to use the project board when available. */
export const setDefaultBoardRpc = defineRpc({
  name: "taskbook.project.default-board",
  input: z.object({ paseoProjectId: paseoProjectIdSchema, id: taskProjectIdSchema.nullable() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Removes a Paseo project's link, releasing as `linkProjectRpc` does; answers with the project it was linked to. */
export const unlinkProjectRpc = defineRpc({
  name: "taskbook.project.unlink",
  input: z.object({ id: taskProjectIdSchema, paseoProjectId: paseoProjectIdSchema, detached: detachedSchema.optional() }),
  output: projectChange,
});

/**
 * Sets extra grants for sessions in this board’s linked folders whose access
 * is `"default"`. Narrowing releases items held outside the new access by `"default"` sessions in
 * this project in the same write and tells their agents. Throws, changing nothing, when Paseo
 * cannot say where a `"default"` holder is.
 */
export const setProjectDefaultAccessRpc = defineRpc({
  name: "taskbook.project.default-access",
  input: z.object({ id: taskProjectIdSchema, access: sessionAccessSchema }),
  output: projectChange,
});

/**
 * Archives a project: it and its items are out of reach until it is restored, and every item a
 * session holds in it is released. If the project had widened default access and linked folders,
 * items in other projects held by `"default"` sessions in those folders are released in the same
 * write and their agents are told. Its items keep their own archive state, and it keeps its links
 * and default access. Fails for a project that is archived.
 */
export const archiveProjectRpc = defineRpc({
  name: "taskbook.project.archive",
  input: z.object({ id: taskProjectIdSchema }),
  output: projectChange,
});

/** Brings an archived project back with its items as they were and the links it still has; fails for one that is not archived. */
export const restoreProjectRpc = defineRpc({
  name: "taskbook.project.restore",
  input: z.object({ id: taskProjectIdSchema }),
  output: projectSchema,
});

/** A project as a command's answer names it to the user and the agent. */
const namedProjectSchema = z.object({ name: z.string(), key: z.string() });

/**
 * `/ptask <key>`: assigns the item to the session and sets a task or epic in progress, in one
 * write. When the session's access does not cover the item's project, the same write adds the
 * project to it (`added`; null when nothing was added). Fails without changing anything when the
 * key is unknown, when another session holds the item and `takeover` is false, or when the item or
 * its project is archived (`archived`).
 */
export const claimTaskRpc = defineRpc({
  name: "taskbook.claim",
  input: z.object({ ref: z.string(), assignee: assigneeSchema, takeover: z.boolean().default(false) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), task: taskSchema, added: namedProjectSchema.nullable() }),
    z.object({ ok: z.literal(false), reason: z.enum(["unknown", "held", "archived"]), message: z.string() }),
  ]),
});

/**
 * An access as `/pboard` and the Tasks dialog's Access row ask for it: the own project's default
 * access (`default`), the session's own project only (`own`), every project (`all`), or its own
 * project plus the projects with these keys, current or former, in any case, as typed (`/pboard`),
 * or with these ids (the Access row).
 */
const accessRequestSchema = z.union([
  z.literal("default"),
  z.literal("own"),
  z.literal("all"),
  z.object({ keys: z.array(z.string().min(1)).min(1) }),
  z.object({ projectIds: z.array(taskProjectIdSchema).min(1) }),
]);
export type AccessRequest = z.infer<typeof accessRequestSchema>;

/**
 * `/pboard` and the Access row: sets the session's access to exactly what is asked, and in the same
 * write releases the items it holds outside the new access (`released`, by key); `reach` is what
 * the access covers now, as `accessReach` tells it the agent. An unknown key or
 * project, or an archived project the access does not have already, changes nothing and answers
 * why. Throws, changing nothing, when Paseo cannot say where a session that holds items is. The
 * app tells the agent (`accessNotice`).
 */
export const setAccessRpc = defineRpc({
  name: "taskbook.access.set",
  input: z.object({ agentId: z.string().min(1), access: accessRequestSchema }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), reach: z.string(), released: z.array(z.string()) }),
    z.object({ ok: z.literal(false), message: z.string() }),
  ]),
});

/** A change from the apps that can release items for lost access, as its own request names it. */
const releasingChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("access"), agentId: z.string().min(1), access: accessRequestSchema }),
  z.object({ kind: z.literal("link"), id: taskProjectIdSchema, paseoProjectId: paseoProjectIdSchema }),
  z.object({ kind: z.literal("unlink"), id: taskProjectIdSchema, paseoProjectId: paseoProjectIdSchema }),
  z.object({ kind: z.literal("create"), project: newProject }),
  z.object({ kind: z.literal("update"), id: z.number().int(), patch: updatePatch }),
  z.object({ kind: z.literal("project-default-access"), id: taskProjectIdSchema, access: sessionAccessSchema }),
  z.object({ kind: z.literal("archive-project"), id: taskProjectIdSchema }),
]);
export type ReleasingChange = z.input<typeof releasingChangeSchema>;

/**
 * What a change would release for lost access, worked out as the change itself does but written
 * nowhere: the preview its confirmation lists. An access the Access row cannot set answers why, as
 * `setAccessRpc` does; any other refusal throws as the change would. At the real change the daemon
 * works it out again, so what it releases can differ.
 */
export const previewReleaseRpc = defineRpc({
  name: "taskbook.release.preview",
  input: releasingChangeSchema,
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), released: z.array(releasedItemSchema), detached: detachedSchema.optional() }),
    z.object({ ok: z.literal(false), message: z.string() }),
  ]),
});

/** An item's history, newest first. */
export const taskHistoryRpc = defineRpc({
  name: "taskbook.history",
  input: z.object({ id: z.number().int() }),
  output: z.object({ events: z.array(taskEventSchema) }),
});

/**
 * Archives an item in any status: it leaves the board with its status unchanged, is released from
 * the session that holds it, and is read-only until it is restored. Fails for an archived item.
 */
export const archiveTaskRpc = defineRpc({
  name: "taskbook.archive",
  input: z.object({ id: z.number().int() }),
  output: taskSchema,
});

/** Brings an archived item back to the board with its status unchanged; fails for an item that is not archived. */
export const restoreTaskRpc = defineRpc({
  name: "taskbook.restore",
  input: z.object({ id: z.number().int() }),
  output: taskSchema,
});

/**
 * Paseo's projects, the folders a project can be linked to. Reading them also brings the links'
 * last-known names and root paths up to date.
 */
export const paseoProjectsRpc = defineRpc({
  name: "taskbook.paseo-projects",
  input: z.object({}),
  output: z.object({ projects: z.array(paseoProjectSchema) }),
});

/** Most archived items one `taskbook.archived` call returns; larger windows load in slices by offset. */
export const ARCHIVE_MAX_LIMIT = 2000;

/**
 * A page of archived items, newest archived first, and how many match in all; plus every project
 * with archived items, whatever the query and project, for the Archived view's project chips.
 */
export const archivedTasksRpc = defineRpc({
  name: "taskbook.archived",
  input: z.object({
    /** Words that must all occur in the key, title or description, as on the board (`matchesText`). */
    query: z.string().default(""),
    /** One project; null for every project. */
    projectId: taskProjectIdSchema.nullable().default(null),
    offset: z.number().int().nonnegative().default(0),
    /** The board reloads every page it shows at once up to this cap, then continues by offset. */
    limit: z.number().int().positive().max(ARCHIVE_MAX_LIMIT).default(50),
  }),
  output: z.object({
    items: z.array(taskSchema),
    total: z.number().int().nonnegative(),
    projectIds: z.array(taskProjectIdSchema),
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

/** One item by id, archived ones too; null when it was deleted, or its project is archived. */
export const getTaskRpc = defineRpc({
  name: "taskbook.get",
  input: z.object({ id: z.number().int() }),
  output: z.object({ task: taskSchema.nullable() }),
});

/**
 * The item a key names now or named before (`resolveKey`), archived ones too; null when none. Fails
 * for an item of an archived project, naming the project.
 */
export const resolveTaskRpc = defineRpc({
  name: "taskbook.resolve",
  input: z.object({ ref: z.string() }),
  output: z.object({ task: taskSchema.nullable() }),
});

/** How many items an archived project holds: the push leaves the items themselves out. */
const archivedProjectCountsSchema = z.object({
  projectId: taskProjectIdSchema,
  /** Its items that are not archived themselves, which Restore puts back on the board. */
  onBoard: z.number().int().nonnegative(),
  /** Its items that are archived themselves, and stay so after Restore. */
  archived: z.number().int().nonnegative(),
});
export type ArchivedProjectCounts = z.infer<typeof archivedProjectCountsSchema>;

/**
 * Every project with its links and default access, archived ones too, and every item except
 * archived ones and those of archived projects, sent on subscribe and again after each change.
 * `archivedEpics` names the archived epics that tasks on the board still belong to, so their rows
 * and tickets can show them. `archivedProjects` counts the items of each archived project.
 * `sessionAccess` holds, by agent id, the explicit access override of every session that does not
 * follow its own project's default (`default`), including explicit own-only overrides.
 */
export const watchTasks = defineSubscription({
  name: "taskbook.watch",
  input: z.object({}),
  event: z.object({
    tasks: z.array(taskSchema),
    projects: z.array(projectSchema),
    archivedEpics: z.array(itemRefSchema),
    archivedProjects: z.array(archivedProjectCountsSchema),
    sessionAccess: z.record(z.string(), sessionAccessSchema),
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
  projectId: taskProjectIdSchema,
  parentId: itemId.nullable().default(null),
});
export type FormFields = z.infer<typeof formFieldsSchema>;

/**
 * Whose draft: an existing item's, or the new item of a project: one for a new task or epic
 * (series `task`) and one for a new note.
 */
const draftScopeSchema = z.union([
  z.object({ taskId: itemId }),
  z.object({ projectId: taskProjectIdSchema, series: seriesSchema.default("task") }),
]);
export type DraftScope = z.infer<typeof draftScopeSchema>;

/**
 * Unsaved editor text, kept by the daemon so a plugin reload or an app restart loses nothing. One
 * per item and per project's new item, shared by every app. Not an item change: no history, no push.
 */
const draftSchema = z.object({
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

/** Upper-case letters and digits, starting with a letter, at most 10 long. */
const KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;

/** A project key as typed, upper-cased; null when it is not a valid key. */
export function cleanKey(text: string): string | null {
  const key = text.trim().toUpperCase();
  return KEY_PATTERN.test(key) ? key : null;
}

/** `HL-12` for a task or epic, `HL-n3` for a note. */
export function formatKey(projectKey: string, series: Series, number: number): string {
  return `${projectKey}-${series === "note" ? "n" : ""}${number}`;
}

/** The key of the item's project: its own key without the number. */
export const projectKeyOf = (task: Pick<Task, "key">) => task.key.slice(0, task.key.lastIndexOf("-"));

export interface ParsedKey {
  /** The project key, upper-case as typed. */
  key: string;
  series: Series;
  number: number;
}

/**
 * `HL-12`, `HL-n3` or `HL-N3`, optionally after `#`. The project key is matched as typed, so it must
 * be upper-case: `hl-12` is not a key. Null when the text is not a key.
 */
export function parseKey(text: string): ParsedKey | null {
  const match = /^#?([A-Z][A-Z0-9]{0,9})-([nN]?)(\d{1,7})$/.exec(text.trim());
  const [, key, note, number] = match ?? [];
  if (key === undefined || number === undefined) return null;
  return { key, series: note ? "note" : "task", number: Number(number) };
}

/** The project a key belongs to, as its current or a former key; keys are never shared, so at most one matches. */
export const projectOfKey = (projects: readonly Project[], key: string): Project | null =>
  projects.find((project) => project.key === key || project.formerKeys.includes(key)) ?? null;

/** The item a key names now or named before a move or key rename. */
export function resolveKey(items: readonly Task[], projects: readonly Project[], ref: string): Task | null {
  const parsed = parseKey(ref);
  if (!parsed) return null;
  const project = projectOfKey(projects, parsed.key);
  if (!project) return null;
  const inSeries = items.filter((item) => seriesOf(item.kind) === parsed.series);
  const here = (item: Task) => item.projectId === project.id && item.number === parsed.number;
  const before = (item: Task) => item.formerPlaces.some((p) => p.projectId === project.id && p.number === parsed.number);
  return inSeries.find(here) ?? inSeries.find(before) ?? null;
}

/** Every key in use or reserved by a project other than `except`, upper-case. */
export function takenKeys(projects: readonly Project[], except: TaskProjectId | null): Set<string> {
  const taken = new Set<string>();
  for (const project of projects) {
    if (project.id === except) continue;
    taken.add(project.key);
    for (const key of project.formerKeys) taken.add(key);
  }
  return taken;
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
  let base = letters
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, words.length >= 2 ? 4 : 3);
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
 * An epic's progress: its done tasks out of all its tasks except cancelled ones and those archived
 * in a status that is not final, which are neither done nor open work. `items` must hold the
 * archived tasks too; clients, which lack them, read `Task.progress` instead.
 */
export function progressOf(epic: Pick<Task, "id">, items: readonly Task[]): { done: number; total: number } {
  const shelved = (item: Task) => item.archivedAt !== null && !isFinal(item);
  const counted = childrenOf(epic, items).filter((item) => item.status !== "cancelled" && !shelved(item));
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
function ticketText(task: Task, epic: ItemRef | null = null): string {
  // A ticket's recipient can lack access to a meta board. Let task_read resolve its details.
  const title = epic && projectKeyOf(task) === projectKeyOf(epic) ? ` (${epic.title})` : "";
  const parent = epic ? ` · Epic: ${epic.key}${title}` : "";
  const lines = [
    `# ${task.key}: ${task.title}`,
    `${KIND_LABEL[task.kind]} · ${STATUS_LABEL[task.status]} · Project: ${task.projectName}${parent}`,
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

/** How a notice to an agent ends, so that it does not read as a new request. */
const NOTICE_ASIDE = "This message is a notice, not a new request: continue with what the user asked for, if it was waiting on this.";

/** How a notice that released items ends: the plain aside could read as a cue to resume them. */
const RELEASED_ASIDE =
  "This message is a notice, not a new request: do not resume the released items; continue with anything else the user asked for.";

/** `BET-2, which is outside` or `BET-2, GAM-1, which are outside`, then `place`: stop working on it or them. */
const lostText = (released: readonly string[], place: string) =>
  released.length === 1
    ? `${released[0]}, which is outside ${place}: stop working on it.`
    : `${released.join(", ")}, which are outside ${place}: stop working on them.`;

/**
 * What the agent is told after the user set its session's access, with `/pboard` or in the Tasks
 * dialog: what it reaches now, as `accessReach` says it, and the items it lost.
 */
export function accessNotice(reach: string, released: readonly string[]): string {
  const lines = [`The user set this session's access: its task_* tools now reach ${reach}.`];
  if (released.length > 0) lines.push(`It no longer holds ${lostText(released, "that access")}`);
  lines.push(released.length > 0 ? RELEASED_ASIDE : NOTICE_ASIDE);
  return lines.join(" ");
}

/**
 * What an agent is told when a change the user made in the app, such as a folder's new link or an
 * item's move, released items it held because they fell outside its access: the change, as
 * `change` says it, and the items it lost.
 */
export function releaseNotice(change: string, released: readonly string[]): string {
  return [change, `This session no longer holds ${lostText(released, "its access now")}`, RELEASED_ASIDE].join(" ");
}

/**
 * The prompt `/ptask` sends after the app took the item: the whole ticket and its steps. `added` is
 * the project the claim added to the session's access, if any.
 */
export function ticketPrompt(
  task: Task,
  extra: string,
  epic: ItemRef | null = null,
  added: { name: string; key: string } | null = null,
): string {
  const lines = [
    task.kind === "note"
      ? `You are now assigned note ${task.key} from the user's Paseo task board, to ingest it.`
      : `You are now assigned ${ticketNoun(task)} ${task.key} from the user's Paseo task board; it is set to In progress.`,
  ];
  if (added)
    lines.push(
      `The user's /ptask added the project ${added.name} (${added.key}) to this session's access, so your task_* tools reach it now.`,
    );
  lines.push("", ticketText(task, epic));
  if (extra.trim()) lines.push("", "## From the user", extra.trim());
  lines.push("", ...ticketSteps(task));
  return lines.join("\n");
}

/**
 * The text of an item attached in the composer. Paseo sends it to the agent as it is and tells the
 * plugin nothing, so the agent takes the item itself. The ticket is a copy from when it was
 * attached, which can be well before the message is sent.
 */
export function attachedTicket(task: Task, epic: ItemRef | null = null): string {
  const take =
    task.kind === "note"
      ? `First take it: task_update ${task.key} with assign "me"; leave its status open.`
      : `First take it: task_update ${task.key} with assign "me" and status in_progress.`;
  return [
    `The user attached ${ticketNoun(task)} ${task.key} from their Paseo task board to this message, to ${task.kind === "note" ? "ingest" : "run"} it.`,
    "If the user's message says otherwise (e.g. only discuss it, or don't take it), follow the message.",
    `${take} If the update is refused (another session holds the item, it is outside this session's access, or it is archived), do not take it over or work on it: tell the user what the refusal says and wait for their answer. The ticket below is a copy from when it was attached; if task_read shows the item finished meanwhile, leave it as it is and tell the user.`,
    "",
    ticketText(task, epic),
    "",
    ...ticketSteps(task),
  ].join("\n");
}

const quoted = (text: string) => `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;
const tagList = (tags: readonly string[]) => (tags.length > 0 ? tags.join(", ") : "none");
/** A project as a move's event names it; an event from before task projects has null for the global board of that time. */
const placeName = (projectId: string | null, projectName: string | null | undefined) => (projectId ? (projectName ?? projectId) : "Global");

/** An item's current key by id; null for a deleted one. */
export type KeyOf = (id: number) => string | null;
const keyText = (keyOf: KeyOf, id: number) => keyOf(id) ?? "a deleted item";

/** What an event did, in one line: `status Todo → Review, assigned to Fix the pill`. */
export function describeEvent(event: TaskEvent, keyOf: KeyOf): string {
  if (event.type === "created") return "created";
  if (event.type === "migrated") return "imported from tasks.json";
  const { changes } = event;
  // A session's archive names the session, for the one continuing it; a project's archive names nobody.
  if (event.type === "released") return `released: its ${changes.releasedFrom?.new ? "session" : "project"} was archived`;
  if (event.type === "revoked") return "released: outside its session's access";
  if (event.type === "attached") return `attached ${changes.attachment?.new?.name ?? "a file"}`;
  if (event.type === "detached") return `removed attachment ${changes.attachment?.old?.name ?? "a file"}`;
  // The user's Archive also releases the item; the plugin's archive of a finished item does not.
  if (event.type === "archived") return changes.assignee?.new === null ? "archived, unassigned" : "archived";
  if (event.type === "restored") return "restored from the archive";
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
