import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorMessage } from "paseo-plugin-core";
import { z } from "zod";
import { DOWNLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES } from "../shared/attachments.js";
import {
  accessCovers,
  activeProjects,
  boardKindSchema,
  canParent,
  effectiveAccess,
  type HolderPlace,
  isWidened,
  nameProblem,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  type ProjectResolution,
  paseoProjectIdSchema,
  projectOfPaseo,
  type SessionAccess,
  type StoredSessionAccess,
  type TaskProjectId,
  taskProjectIdSchema,
} from "../shared/projects.js";
import {
  type Actor,
  type ArchivedProjectCounts,
  type Assignee,
  type Attachment,
  type BulkAction,
  byRecent,
  type Changes,
  type CreateInput,
  changesSchema,
  childrenOf,
  cleanKey,
  createInput,
  type DetachedTask,
  type Draft,
  type DraftScope,
  defaultStatus,
  EVENT_TYPES,
  type EventType,
  type FormFields,
  formatKey,
  type ItemRef,
  isFinal,
  itemStatusSchema,
  kindSchema,
  matchesText,
  type NewProject,
  parseKey,
  progressOf,
  refOf,
  resolveKey,
  type Series,
  SYSTEM,
  seriesOf,
  statusesOf,
  suggestKey,
  type Task,
  type TaskEvent,
  takenKeys,
  type UpdatePatch,
  updatePatch,
} from "../shared/tasks.js";
import { archiveDue } from "./archive.js";
import { attachmentPath, itemDir, type StagedFile, stageCopy } from "./attachments.js";
import { backupBeforeUpgrade, backupDaily } from "./backups.js";
import { deleteDraft, readDraft, writeDraft } from "./drafts.js";
import { MIGRATIONS, migrate, schemaVersion } from "./schema.js";

/** An item with an assignee that is not `agentId`. */
export class HeldError extends Error {
  readonly task: Task;
  constructor(task: Task) {
    super(
      `${task.key} is assigned to another session (${task.assignee?.title ?? task.assignee?.agentId}). ` +
        "Take it over only when the user asks you to.",
    );
    this.task = task;
  }
}

export class UnknownKeyError extends Error {
  readonly ref: string;
  constructor(ref: string) {
    super(
      parseKey(ref)
        ? `No item ${ref.trim()} on the board.`
        : `"${ref}" is not a key; keys look like HL-12, or HL-n3 for a note, with the board key in capitals.`,
    );
    this.ref = ref;
  }
}

/**
 * A change to an item of an archived project, a new item in one or a move into one, and a key that
 * names one of its items: an archived project is out of reach, for the apps and for agents, until
 * the user restores it. The one wording of that refusal.
 */
export class ArchivedProjectError extends Error {
  readonly project: Project;
  /** The key the caller named the item by; null when it named the project itself. */
  readonly key: string | null;
  constructor(project: Project, key: string | null) {
    super(
      key === null
        ? `The project ${project.name} is archived; the user can restore it in the Paseo app.`
        : `${key} is in the archived project ${project.name}; the user can restore the project in the Paseo app.`,
    );
    this.project = project;
    this.key = key;
  }
}

/**
 * A change to an archived item, or a session taking one: an archived item is read-only, for the
 * apps and for agents, until the user restores it. The one wording of that refusal.
 */
export class ArchivedItemError extends Error {
  /** The key the caller named the item by. */
  readonly key: string;
  constructor(key: string) {
    super(`${key} is archived and read-only until it is restored; the user can restore it in the Paseo app.`);
    this.key = key;
  }
}

/**
 * Internal signal for `setProjectDefaultAccess` and `archiveProjectReleasing`: the write needs
 * Paseo places for these `"default"` holders to determine which cross-project items to release.
 */
export class NeedsHolderPlaces extends Error {
  readonly holders: readonly string[];
  constructor(holders: readonly string[]) {
    super(`Could not check held items without places for ${holders.join(", ")}.`);
    this.holders = holders;
  }
}

/**
 * What the apps get: every project with its links and default access, archived ones too, the items
 * on the board, without archived items and without the items of archived projects, and the explicit
 * access overrides of sessions that do not follow their project's default.
 */
export interface Snapshot {
  tasks: Task[];
  projects: Project[];
  /** The archived epics of tasks on the board. */
  archivedEpics: ItemRef[];
  /** How many items each archived project holds, since the items themselves are left out. */
  archivedProjects: ArchivedProjectCounts[];
  /** By agent id, the explicit access override of every session not in `"default"` mode. */
  sessionAccess: Record<string, SessionAccess>;
}

/** A session's stored access choice, and whether it was set, by the user or a handoff. */
export interface StoredAccess {
  access: StoredSessionAccess;
  /** False for a session with no `session_grants` row yet (handoff settlement has not run). */
  set: boolean;
}

/** Where each session that holds items is, by agent id, resolved through Paseo before a change. */
export type HolderPlaces = ReadonlyMap<string, HolderPlace>;

/**
 * How a change releases the items that fall outside their holders' access. Each holder the change
 * concerns needs a place; a change whose holder has none fails without writing anything.
 */
export interface Release {
  /** Link edits can detach only the epic relationships confirmed by the user. */
  confirmed?: readonly DetachedTask[];
  places: HolderPlaces;
  /** Whom the `revoked` events name: the user for a change the user made, the system for the backstop. */
  actor: Actor;
  /** Work out what the change would release and write nothing: the preview its confirmation shows. */
  dryRun?: boolean;
}

/** `/ptask`'s claim: the item as claimed, and the project the claim added to the session's access, if any. */
export interface Claimed {
  task: Task;
  added: Project | null;
}

/** A change's result, and the items it released for lost access as they were held, holder included. */
export interface Releasing<T> {
  detached?: DetachedTask[];
  result: T;
  released: Task[];
}

/** Extra behavior for `TaskStore.update` inside the same write transaction. */
export interface UpdateOptions {
  /** Agent's access to tasks that would lose their epic. */
  canDetach?: (task: Task) => boolean;
  /** Rolls back the transaction and returns the item as the change would leave it. */
  dryRun?: boolean | undefined;
  /** Assigns or unassigns the item in the same transaction; fails the whole update on `HeldError` or validation error. */
  assignment?: { assignee: Assignee | null; takeover: boolean } | undefined;
  /** Item ids added to a note's `produced` links inside the transaction, preserving links added concurrently. */
  addProduced?: readonly number[] | undefined;
}

/** The current item, projects and receiving session's stored access inside `TaskStore.assign`'s transaction. */
export interface AssignState {
  task: Task;
  projects: readonly Project[];
  /** The receiving session's current stored access; null when unassigning. */
  access: StoredSessionAccess | null;
}

export interface ArchivedQuery {
  query: string;
  /** One project; null for every project. */
  projectId: TaskProjectId | null;
  offset: number;
  limit: number;
}

export interface ArchivedPage {
  items: Task[];
  total: number;
  /** Every project with archived items, whatever the query and project; archived projects are left out. */
  projectIds: TaskProjectId[];
}

export interface StoreFiles {
  /** The SQLite database. */
  database: string;
  /** Directory of the daily copies. */
  backups: string;
  /** Directory of the attachment files, one folder per item; see `server/attachments.ts`. */
  attachments: string;
}

/** Image types the apps show from the file itself when no preview was stored. */
const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** The largest file sent to the apps as its own preview: one upload chunk, a size known to pass. */
const MAX_PREVIEW_BYTES = UPLOAD_CHUNK_BYTES;

const BACKUPS_KEPT = 7;
/** How often to check whether today's backup exists yet. */
const BACKUP_CHECK_MS = 60 * 60 * 1000;
/**
 * How long a write waits for a lock held by another connection, such as `sqlite3` in a terminal.
 * `node:sqlite` waits synchronously, blocking the plugin's thread meanwhile, so keep it short.
 */
const BUSY_TIMEOUT_MS = 1000;

/**
 * The projects and their items, in a SQLite database that this plugin process alone writes. Every
 * read goes to the database. Each change runs in one synchronous transaction, so changes never
 * interleave, and none waits on Paseo. Every change to an item writes a history event. Projects
 * exist only once `createProject` made them: no other call creates one.
 */
export class TaskStore {
  private db: DatabaseSync | null = null;
  /** Set by `close()`: a reload replaced this store, so calls still reaching it must not reopen the file. */
  private closed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private readonly files: StoreFiles;
  private readonly report: (err: unknown) => void;

  constructor(files: StoreFiles, report: (err: unknown) => void) {
    this.files = files;
    this.report = report;
  }

  /** Opens the database, making today's backup, and checks hourly for the next day's. */
  start(): void {
    try {
      this.connection();
    } catch (err) {
      // Every call reports it again and retries the open, after the user fixed the cause.
      this.report(err);
    }
    this.timer = setInterval(() => this.backup(new Date()), BACKUP_CHECK_MS);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db?.close();
    this.db = null;
  }

  /** Copies the database for `now`'s day unless that copy exists, keeping the newest 7. */
  backup(now: Date): string | null {
    if (!this.db) return null;
    try {
      return backupDaily(this.db, this.files.backups, now, BACKUPS_KEPT);
    } catch (err) {
      this.report(new Error(`backup failed: ${errorMessage(err)}`));
      return null;
    }
  }

  async snapshot(): Promise<Snapshot> {
    return this.read(readSnapshot);
  }

  /** Every item, archived ones too, newest change first; without the items of archived projects. */
  async list(): Promise<Task[]> {
    return [...inReach(this.read(readState)).tasks].sort(byRecent);
  }

  /**
   * A page of archived items matching the query, newest archived first, and how many match; plus
   * every project with archived items, whatever the query and project. An archived project's
   * items are not among them.
   */
  async archived({ query, projectId, offset, limit }: ArchivedQuery): Promise<ArchivedPage> {
    const archived = inReach(this.read(readState))
      .tasks.filter((item) => item.archivedAt !== null)
      .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "") || b.id - a.id);
    const matching = archived.filter((item) => (projectId === null || item.projectId === projectId) && matchesText(item, query));
    return {
      items: matching.slice(offset, offset + limit),
      total: matching.length,
      projectIds: [...new Set(archived.map((item) => item.projectId))],
    };
  }

  /**
   * The archived items related to an item: its epic, an epic's tasks, a note's produced items, the
   * notes it came from, and the epics and links its history names. Without those in an archived project.
   */
  async related(id: number): Promise<Task[]> {
    const { tasks } = inReach(this.read(readState));
    const item = tasks.find((candidate) => candidate.id === id);
    if (!item) throw new Error(`Item ${id} does not exist`);
    const ids = new Set<number | null>([item.parentId, ...item.produced]);
    for (const other of tasks) if (other.parentId === id || other.produced.includes(id)) ids.add(other.id);
    for (const { changes } of readEvents(this.connection(), id)) {
      for (const named of [
        changes.parentId?.old,
        changes.parentId?.new,
        ...(changes.produced?.old ?? []),
        ...(changes.produced?.new ?? []),
      ]) {
        if (named !== undefined) ids.add(named);
      }
    }
    return tasks.filter((candidate) => candidate.archivedAt !== null && ids.has(candidate.id));
  }

  /**
   * The automatic archive: archives every item whose final status has not changed for `days` days,
   * none for 0 (see `archiveDue`), each with an `archived` event by the plugin. Leaves `updatedAt`
   * and the assignment alone. Returns the items it archived. Skips the items of archived projects,
   * which are due again once restored.
   */
  async archive(now: Date, days: number): Promise<Task[]> {
    if (days <= 0) return [];
    return this.transaction((db) => {
      const at = now.toISOString();
      const due = inReach(readState(db)).tasks.filter(
        (item) => item.archivedAt === null && isFinal(item) && archiveDue(item, readEvents(db, item.id), now, days),
      );
      return due.map((item) => {
        const after = { ...item, archivedAt: at };
        commit(db, item, after, { type: "archived", actor: SYSTEM, at, keepUpdatedAt: true });
        return after;
      });
    });
  }

  /** Every project with its links, by name, archived ones too. */
  async projects(): Promise<Project[]> {
    return this.read(readProjects);
  }

  /** The item with this id; null when there is none, or it is in an archived project. */
  async get(id: number): Promise<Task | null> {
    return inReach(this.read(readState)).tasks.find((task) => task.id === id) ?? null;
  }

  /**
   * The item a key such as `HL-12` or `HL-n3` names now or named before a move or key rename; null
   * when it names none. Throws `ArchivedProjectError` for an item that is in an archived project now.
   */
  async resolve(ref: string): Promise<Task | null> {
    const state = this.read(readState);
    const task = resolveKey(state.tasks, state.projects, ref);
    if (task) reachable(state, task, ref.trim());
    return task;
  }

  /** The item's history, newest first. */
  async history(id: number): Promise<TaskEvent[]> {
    const db = this.connection();
    if (!db.prepare("SELECT 1 FROM items WHERE id = ?").get(id)) throw new Error(`Item ${id} does not exist`);
    return readEvents(db, id);
  }

  /** A new task, epic or note in an existing project that is not archived; the status defaults by kind. */
  async create(input: CreateInput, actor: Actor): Promise<Task> {
    const parsed = createInput.parse(input);
    return this.transaction((db) => {
      const state = readState(db);
      const project = activeProject(state.projects, parsed.projectId);
      const at = now();
      const series = seriesOf(parsed.kind);
      const candidate: Task = {
        id: 0,
        kind: parsed.kind,
        key: "",
        number: 1,
        formerPlaces: [],
        formerKeys: [],
        title: parsed.title.trim(),
        description: parsed.description,
        status: parsed.status ?? defaultStatus(parsed.kind),
        projectId: project.id,
        projectName: project.name,
        parentId: parsed.parentId,
        produced: [],
        assignee: null,
        releasedFrom: null,
        createdAt: at,
        updatedAt: at,
        attachments: [],
        archivedAt: null,
        progress: null,
      };
      validate(state, null, candidate);
      const number = allocate(db, project.id, series);
      const row = db
        .prepare(
          `INSERT INTO items (kind, board_id, series, number, parent_id, title, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          candidate.kind,
          project.id,
          series,
          number,
          candidate.parentId,
          candidate.title,
          candidate.description,
          candidate.status,
          at,
          at,
        );
      const id = Number(row?.id);
      record(db, id, { type: "created", actor, at }, {});
      return taskById(db, id);
    });
  }

  /**
   * Changes the fields `patch` names. A move to another project, which must exist and not be
   * archived, gives a new number there. Tasks and epics keep eligible relationships across moves. Throws
   * `ArchivedItemError` for an archived item, whatever the patch. `options` can also assign the
   * item, add `produced` links to the current ones, or run as a `dryRun` in the same transaction.
   */
  async update(id: number, patchInput: UpdatePatch, actor: Actor, options: UpdateOptions = {}): Promise<Task> {
    const patch = updatePatch.parse(patchInput);
    return this.transaction((db) => updateItem(db, id, patch, actor, options), options.dryRun);
  }

  /**
   * `update` by the user, which in the same change releases the item when it moves outside its
   * holder's access, as `revoked` events by `release.actor`. `release.places` needs the holder's
   * place; returns the item as it is afterwards and the released items as they were held.
   */
  async updateReleasing(id: number, patchInput: UpdatePatch, actor: Actor, release: Release): Promise<Releasing<Task>> {
    const patch = updatePatch.parse(patchInput);
    return this.transaction((db) => {
      const holder = updateItem(db, id, patch, actor).assignee?.agentId;
      const released = releaseOutside(db, holder === undefined ? [] : [holder], release);
      return { result: taskById(db, id), released };
    }, release.dryRun);
  }

  /**
   * Deletes the item with its history and attachments; their files go once the delete has committed.
   * An epic's tasks stay, without an epic, which their history records. The user can delete an
   * archived item; an agent cannot, as it cannot change one.
   */
  async delete(id: number, actor: Actor, canDetach?: (task: Task) => boolean): Promise<boolean> {
    const deleted = this.transaction((db) => {
      const state = readState(db);
      const item = state.tasks.find((candidate) => candidate.id === id);
      if (!item) return false;
      if (actor.kind === "agent") writable(state, item, item.key);
      else reachable(state, item, item.key);
      if (item.kind === "epic") unparentChildren(db, state, item, actor, now(), null, canDetach);
      return db.prepare("DELETE FROM items WHERE id = ?").run(id).changes > 0;
    });
    if (deleted) this.removeFiles(itemDir(this.files.attachments, id));
    return deleted;
  }

  /** Where an attachment's file is stored. */
  attachmentPath(taskId: number, attachment: Pick<Attachment, "id" | "name">): string {
    return attachmentPath(this.files.attachments, taskId, attachment);
  }

  /**
   * Adds a staged file to the item in one transaction: the row, an `attached` event, and the file
   * moved into the item's folder. Takes over `staged.path`: it is moved, or deleted on failure.
   * Leaves the item's `updatedAt` alone, so a restored draft does not read as overtaken.
   */
  async attach(taskId: number, staged: StagedFile, thumbnail: string | null, actor: Actor): Promise<Attachment> {
    const file = { path: staged.path };
    try {
      return this.transaction((db) => {
        changeable(readState(db), taskId);
        const at = now();
        const row = db
          .prepare(
            `INSERT INTO attachments (item_id, name, mime, size, sha256, thumbnail, added_by, added_by_title, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(taskId, staged.name, staged.mime, staged.size, staged.sha256, thumbnail, ...actorColumns(actor), at);
        const id = Number(row?.id);
        const target = this.attachmentPath(taskId, { id, name: staged.name });
        mkdirSync(dirname(target), { recursive: true });
        renameSync(staged.path, target);
        file.path = target;
        record(db, taskId, { type: "attached", actor, at }, { attachment: { old: null, new: { id, name: staged.name } } });
        const added = readAttachments(db, id).get(taskId)?.[0];
        if (!added) throw new Error(`Attachment ${id} was not stored`);
        return added;
      });
    } catch (err) {
      rmSync(file.path, { force: true });
      throw err;
    }
  }

  /** Copies a local file to the item, as `attach` does with an upload; refuses non-files and files over the limit. */
  async attachFile(taskId: number, source: string, name: string, actor: Actor): Promise<Attachment> {
    return this.attach(taskId, await stageCopy(this.files.attachments, source, name), null, actor);
  }

  /** Removes an attachment with a `detached` event; its file goes once that has committed. */
  async detach(taskId: number, attachmentId: number, actor: Actor): Promise<void> {
    const removed = this.transaction((db) => {
      const state = readState(db);
      const item = state.tasks.find((candidate) => candidate.id === taskId);
      if (item) writable(state, item, item.key);
      const attachment = readAttachments(db, attachmentId).get(taskId)?.[0];
      if (!attachment) throw new Error(`Attachment ${attachmentId} is not on item ${taskId}.`);
      db.prepare("DELETE FROM attachments WHERE id = ?").run(attachmentId);
      const ref = { id: attachment.id, name: attachment.name };
      record(db, taskId, { type: "detached", actor, at: now() }, { attachment: { old: ref, new: null } });
      return attachment;
    });
    this.removeFiles(this.attachmentPath(taskId, removed));
  }

  /**
   * An image attachment's preview as a data URL: the stored one, else the file itself when it is a
   * small PNG, JPEG, WebP or GIF; null otherwise.
   */
  async thumbnail(attachmentId: number): Promise<string | null> {
    const found = this.connection().prepare("SELECT item_id, name, mime, size, thumbnail FROM attachments WHERE id = ?").get(attachmentId);
    if (!found) throw new Error(`Attachment ${attachmentId} does not exist`);
    const row = thumbnailRow.parse(found);
    if (row.thumbnail) return row.thumbnail;
    if (!PREVIEWABLE.has(row.mime) || row.size > MAX_PREVIEW_BYTES) return null;
    const bytes = await readFile(this.attachmentPath(row.item_id, { id: attachmentId, name: row.name }));
    return `data:${row.mime};base64,${bytes.toString("base64")}`;
  }

  /**
   * `DOWNLOAD_CHUNK_BYTES` of an image attachment's file from `offset`, base64, with the file's size
   * and type. Throws for an attachment that is not an image.
   */
  async imageChunk(attachmentId: number, offset: number): Promise<{ data: string; size: number; mime: string }> {
    const found = this.connection().prepare("SELECT item_id, name, mime, size, thumbnail FROM attachments WHERE id = ?").get(attachmentId);
    if (!found) throw new Error(`Attachment ${attachmentId} does not exist`);
    const row = thumbnailRow.parse(found);
    if (!row.mime.startsWith("image/")) throw new Error(`${row.name} is not an image.`);
    const file = await open(this.attachmentPath(row.item_id, { id: attachmentId, name: row.name }), "r");
    try {
      const buffer = Buffer.alloc(Math.max(0, Math.min(DOWNLOAD_CHUNK_BYTES, row.size - offset)));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      return { data: buffer.subarray(0, bytesRead).toString("base64"), size: row.size, mime: row.mime };
    } finally {
      await file.close();
    }
  }

  /** Deletes a file or folder of attachments; a failure is reported, since the database already moved on. */
  private removeFiles(path: string): void {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      this.report(new Error(`deleting ${path} failed: ${errorMessage(err)}`));
    }
  }

  /**
   * Assigns the item to `assignee`, or unassigns it with null. Throws `HeldError` when another
   * session holds it and `takeover` is false. `guard`, if given, runs inside the write transaction
   * against the item's current state and can throw to abort without writing.
   */
  async assign(
    id: number,
    assignee: Assignee | null,
    takeover: boolean,
    actor: Actor,
    guard?: (state: AssignState) => void,
  ): Promise<Task> {
    return this.transaction((db) => {
      const state = readState(db);
      const before = changeable(state, id);
      guard?.({ task: before, projects: state.projects, access: assignee ? readAccess(db, assignee.agentId).access : null });
      if (assignee && !takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      commit(db, before, { ...before, assignee, releasedFrom: null }, { type: "assigned", actor, at: now() });
      return taskById(db, id);
    });
  }

  /**
   * `/ptask`: assigns the item named by `ref` and sets a task or epic in progress, in one write; a
   * note keeps its status. When the assignee's access does not cover the item's project, the same
   * write adds the project to it, so the session holds only items within its access. `place` is
   * where the session is, resolved through Paseo before the call, which gives its own project; when
   * it is not known (null, or `gone`), the project is added unless the access has it, which only
   * keeps an own project after a relink. Throws `ArchivedItemError` for an archived item, which no
   * session can take, and adds nothing for a refused claim.
   */
  async claim(ref: string, assignee: Assignee, takeover: boolean, actor: Actor, place: HolderPlace | null): Promise<Claimed> {
    return this.transaction((db) => {
      const state = readState(db);
      const before = resolveKey(state.tasks, state.projects, ref);
      if (!before) throw new UnknownKeyError(ref);
      writable(state, before, ref.trim());
      if (!takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      const added = widenTo(db, state, assignee.agentId, projectById(state.projects, before.projectId), place, { strictPlace: true });
      const status = before.kind === "note" ? before.status : "in_progress";
      commit(db, before, { ...before, assignee, releasedFrom: null, status }, { type: "claimed", actor, at: now() });
      return { task: taskById(db, before.id), added };
    });
  }

  /**
   * Archives an item by hand, in any status, which it keeps, as an `archived` event by `actor`. The
   * item is released for good, as `archiveProject` releases a project's items: no session that
   * continues another inherits it. Leaves `updatedAt` alone, as the automatic archive does. Throws
   * for an item that is archived.
   */
  async archiveItem(id: number, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const before = reachableItem(readState(db), id);
      archiveManually(db, before, actor, now());
      return taskById(db, id);
    });
  }

  /** Status and manual archive leave relationships intact, so all checks can use one snapshot. */
  async bulk(ids: readonly number[], action: BulkAction, actor: Actor): Promise<{ changed: number }> {
    return this.transaction((db) => {
      const state = readState(db);
      const at = now();
      let changed = 0;
      for (const id of new Set(ids)) {
        const before = changeable(state, id);
        if (action.type === "archive") {
          archiveManually(db, before, actor, at);
        } else {
          if (before.status === action.status) continue;
          const after = { ...before, status: action.status };
          validate(state, before, after);
          commit(db, before, after, { type: "updated", actor, at });
        }
        changed++;
      }
      return { changed };
    });
  }

  /**
   * Brings an archived item back to the board with its status unchanged, as a `restored` event:
   * the only way out of the archive. `archiveDue` counts a final status's days from that event.
   * Leaves `updatedAt` alone, as archiving does. Throws for an item that is not archived.
   */
  async restore(id: number, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const before = reachableItem(readState(db), id);
      if (before.archivedAt === null) throw new Error(`${before.key} is not archived.`);
      commit(db, before, { ...before, archivedAt: null }, { type: "restored", actor, at: now(), keepUpdatedAt: true });
      return taskById(db, id);
    });
  }

  /** An archived session lets go of its items, archived ones too; a session continuing it can take them back. */
  async release(agentId: string): Promise<void> {
    this.transaction((db) => {
      const at = now();
      for (const task of readState(db).tasks) {
        if (task.assignee?.agentId !== agentId) continue;
        const after = { ...task, assignee: null, releasedFrom: agentId };
        commit(db, task, after, { type: "released", actor: SYSTEM, at, keepUpdatedAt: true });
      }
    });
  }

  /**
   * Moves the items a session holds, or held when it was archived, to the session continuing it;
   * archived ones too, which stay archived. Unless the successor's access is `all`, the projects of
   * those items that its access lacks are added to it in the same change, so nothing it takes over
   * falls outside. `place` is where the successor is, resolved through Paseo before the call, which
   * gives its own project; when it is not known (null, or `gone`), each project is added unless the
   * access has it, as in `claim`.
   */
  async inherit(fromAgentId: string, to: Assignee, place: HolderPlace | null): Promise<number> {
    return this.transaction((db) => {
      const state = readState(db);
      const at = now();
      let count = 0;
      const projects = new Set<TaskProjectId>();
      for (const task of state.tasks) {
        const held = task.assignee?.agentId === fromAgentId || (task.assignee === null && task.releasedFrom === fromAgentId);
        if (!held) continue;
        commit(db, task, { ...task, assignee: to, releasedFrom: null }, { type: "inherited", actor: SYSTEM, at, keepUpdatedAt: true });
        projects.add(task.projectId);
        count += 1;
      }
      // A handoff never releases: the successor's access gains what it takes over and lacks.
      const current = readAccess(db, to.agentId).access;
      if (current !== "default" && current.all) return count;
      for (const id of projects) widenTo(db, state, to.agentId, projectById(state.projects, id), place);
      return count;
    });
  }

  /**
   * The session's stored access choice (`"default"` or an explicit override) and whether it was
   * set, by the user or a handoff.
   */
  async access(agentId: string): Promise<StoredAccess> {
    return this.read((db) => readAccess(db, agentId));
  }

  /**
   * `/pboard`: sets the session's access to `"default"` (follow the folder’s associated boards and grants
   * live) or an explicit `SessionAccess` override, replacing any inherited access and added
   * projects. Throws for a project that does not exist, and for an archived one the access does not
   * have already. With `release`, the items the session holds outside the new effective access are
   * released in the same change, as `revoked` events by `release.actor`; `release.places` needs the
   * session's place when it holds items. Returns the released items as they were held. The access
   * stays when the session is archived, for a session that continues it. Writes nothing when
   * nothing changes.
   */
  async setAccess(agentId: string, access: StoredSessionAccess, release?: Release): Promise<Task[]> {
    return this.transaction((db) => {
      writeAccess(db, agentId, access);
      return release ? releaseOutside(db, [agentId], release) : [];
    }, release?.dryRun);
  }

  /**
   * Gives a session that continues another its predecessor's stored access as it is now and returns
   * the successor's: `"default"` stays `"default"` unless the successor already gained added
   * projects (such as from an earlier `inherit`), `all` stays `all`, and custom added projects join
   * with any the successor already has. Settled once: a session whose access was set already keeps
   * it, so what the predecessor gets or loses later does not reach it. Releases nothing.
   */
  async inheritAccess(fromAgentId: string, toAgentId: string): Promise<StoredSessionAccess> {
    return this.transaction((db) => {
      const settled = readAccess(db, toAgentId);
      if (settled.set) return settled.access;
      const { access: from } = readAccess(db, fromAgentId);
      if (from === "default") {
        const hasAdded = settled.access !== "default" && !settled.access.all && settled.access.added.length > 0;
        const mode = hasAdded ? "custom" : "default";
        db.prepare("INSERT INTO session_grants (agent_id, mode, inherited_from, set_at) VALUES (?, ?, ?, ?)").run(
          toAgentId,
          mode,
          fromAgentId,
          now(),
        );
      } else if (from.all) {
        db.prepare("INSERT INTO session_grants (agent_id, mode, inherited_from, set_at) VALUES (?, 'all', ?, ?)").run(
          toAgentId,
          fromAgentId,
          now(),
        );
        // With `all`, added projects mean nothing, and `/pboard` replaces them anyway.
        db.prepare("DELETE FROM session_added_projects WHERE agent_id = ?").run(toAgentId);
      } else {
        db.prepare("INSERT INTO session_grants (agent_id, mode, inherited_from, set_at) VALUES (?, 'custom', ?, ?)").run(
          toAgentId,
          fromAgentId,
          now(),
        );
        addProjects(db, toAgentId, from.added);
      }
      return readAccess(db, toAgentId).access;
    });
  }

  /**
   * Whether `inherit` has items to hand a successor of the session: items it holds, or held when it
   * was archived.
   */
  async handsOver(fromAgentId: string): Promise<boolean> {
    const sql = "SELECT id FROM items WHERE assignee_agent_id = ? OR (assignee_agent_id IS NULL AND released_from = ?) LIMIT 1";
    return this.read((db) => rows(db, idRow, sql, fromAgentId, fromAgentId).length > 0);
  }

  /** The agent ids of the sessions that hold items: the holders a change to links needs places for. */
  async holders(): Promise<string[]> {
    return this.read(readHolders);
  }

  /**
   * The backstop for a change on Paseo's side: releases the items the session holds outside its
   * access, as `revoked` events by `release.actor`, and returns them as they were held.
   * `release.places` needs the session's place when it holds items.
   */
  async releaseOutsideAccess(agentId: string, release: Release): Promise<Task[]> {
    return this.transaction((db) => releaseOutside(db, [agentId], release), release.dryRun);
  }

  /**
   * A new project without items and without a folder. The key is `key` when given, else one
   * suggested from the name that no project uses or used. Throws for a name that is empty, reserved
   * or taken, for a key that is invalid or taken, and for a Paseo project to link, which only
   * `createProjectReleasing` links, so that no link skips the release.
   */
  async createProject(input: NewProject): Promise<Project> {
    if (input.paseoProjectId !== undefined) throw new Error("A project for a folder is created with createProjectReleasing.");
    return this.transaction((db) => newProject(db, input));
  }

  /**
   * A new project as `createProject` makes it; with `paseoProjectId`, that Paseo project is linked
   * to it in the same change, as `linkProjectReleasing` links it, so the project never exists
   * without the link. In the same change it releases the items that fall outside their holders'
   * access because the folder's sessions get this project as their own. `release.places` needs
   * every holder's place (`holders`).
   */
  async createProjectReleasing(input: NewProject, release: Release): Promise<Releasing<Project>> {
    return this.transaction((db) => releasingForAll(db, newProject(db, input), release), release.dryRun);
  }

  /** Renames a project; its items show the new name at the next read. */
  async renameProject(id: TaskProjectId, text: string): Promise<Project> {
    return this.transaction((db) => {
      const projects = readProjects(db);
      const project = projectById(projects, id);
      const name = validName(projects, text, id);
      if (name !== project.name) db.prepare("UPDATE boards SET name = ? WHERE id = ?").run(name, id);
      return projectById(readProjects(db), id);
    });
  }

  /** Changes a project's key; the old key stays reserved and keeps finding its items. */
  async setProjectKey(id: TaskProjectId, text: string): Promise<Project> {
    return this.transaction((db) => {
      const projects = readProjects(db);
      const project = projectById(projects, id);
      const key = freeKey(text, takenKeys(projects, id));
      if (project.key === key) return project;
      db.prepare("DELETE FROM board_former_keys WHERE board_id = ? AND key = ?").run(id, key);
      db.prepare(
        `INSERT INTO board_former_keys (key, board_id, position)
         VALUES (?, ?, (SELECT coalesce(max(position) + 1, 0) FROM board_former_keys WHERE board_id = ?))`,
      ).run(project.key, id, id);
      db.prepare("UPDATE boards SET key = ? WHERE id = ?").run(key, id);
      return projectById(readProjects(db), id);
    });
  }

  /**
   * Sets a board’s extra grants for sessions in its directly linked folders whose
   * access is `"default"`. Throws for an archived source project, for self in `added`, for a target
   * that does not exist, and for an archived target not already in the project's default access.
   * When active coverage narrows and the project has linked folders, releases items held outside
   * the new access by `"default"` sessions in those folders, throwing `NeedsHolderPlaces`
   * if `release.places` lacks any candidate `"default"` holder. Writes nothing when unchanged.
   */
  async setProjectDefaultAccess(id: TaskProjectId, access: SessionAccess, release: Release): Promise<Releasing<Project>> {
    return this.transaction((db) => {
      const beforeState = readState(db);
      const project = activeProject(beforeState.projects, id);
      const had = project.defaultAccess.all ? [] : project.defaultAccess.added;
      const added = access.all ? [] : [...new Set(access.added)];
      for (const targetId of added) {
        if (targetId === id) throw new Error("A project already includes itself.");
        const target = projectById(beforeState.projects, targetId);
        if (target.archivedAt !== null && !had.includes(targetId)) throw new ArchivedProjectError(target, null);
      }
      const unchanged =
        project.defaultAccess.all === access.all && had.length === added.length && had.every((entry) => added.includes(entry));
      if (unchanged) return { result: project, released: [] };
      const activeBefore = activeDefaultTargetIds(project.defaultAccess, beforeState.projects);
      const activeAfter = activeDefaultTargetIds(access, beforeState.projects);
      const narrows = activeAfter !== null && (activeBefore === null || activeBefore.some((targetId) => !activeAfter.includes(targetId)));
      let affected: string[] = [];
      if (narrows && project.links.length > 0) {
        // Scope candidates to items whose project actually lost coverage: when narrowing from a
        // selected list, only dropped targets; when narrowing from `all`, any project outside `coveredAfter`.
        const lost = activeBefore === null ? null : new Set(activeBefore.filter((targetId) => !activeAfter.includes(targetId)));
        const coveredAfter = new Set([id, ...activeAfter]);
        const isLost = (projectId: TaskProjectId) => (lost !== null ? lost.has(projectId) : !coveredAfter.has(projectId));
        affected = affectedDefaultHolders(db, beforeState, project, isLost, release);
      }
      db.prepare("UPDATE boards SET default_access_all = ? WHERE id = ?").run(access.all ? 1 : 0, id);
      db.prepare("DELETE FROM board_default_projects WHERE board_id = ? AND target_board_id NOT IN (SELECT value FROM json_each(?))").run(
        id,
        JSON.stringify(added),
      );
      const insert = db.prepare("INSERT OR IGNORE INTO board_default_projects (board_id, target_board_id) VALUES (?, ?)");
      for (const targetId of added) insert.run(id, targetId);
      const updated = projectById(readProjects(db), id);
      const released = affected.length > 0 ? releaseOutside(db, affected, release) : [];
      return { result: updated, released };
    }, release.dryRun);
  }

  /**
   * Archives a project: it and its items are out of reach until `restoreProject`. Archiving is a
   * state of the project alone, so each item keeps its own archive state and its place in "newest
   * change first", and the project keeps its links, default access, name and keys. In the same
   * change, every item a session holds in it, or held when that session was archived, is released
   * for good, by `actor`, an archived item too: no session continuing another inherits it. Throws
   * for a project that is archived, or with `NeedsHolderPlaces` if the project has widened default
   * access and `"default"` sessions hold items in covered other projects (use
   * `archiveProjectReleasing`).
   */
  async archiveProject(id: TaskProjectId, actor: Actor): Promise<Project> {
    return this.transaction((db) => archiveProjectInTx(db, id, actor, undefined).result);
  }

  /**
   * Archives a project as `archiveProject` does, and when it had widened default access and linked
   * folders, also releases items in other projects held by `"default"` sessions in those folders as
   * `revoked` events in the same transaction. Throws `NeedsHolderPlaces` when `release.places`
   * lacks any candidate `"default"` holder.
   */
  async archiveProjectReleasing(id: TaskProjectId, release: Release): Promise<Releasing<Project>> {
    return this.transaction((db) => archiveProjectInTx(db, id, release.actor, release), release.dryRun);
  }

  /**
   * Brings an archived project back with the items it had, each archived or on the board as before,
   * and with the links it still has. Throws for a project that is not archived.
   */
  async restoreProject(id: TaskProjectId): Promise<Project> {
    return this.transaction((db) => {
      const project = projectById(readProjects(db), id);
      if (project.archivedAt === null) throw new Error(`${project.name} is not archived.`);
      db.prepare("UPDATE boards SET archived_at = NULL WHERE id = ?").run(id);
      return projectById(readProjects(db), id);
    });
  }

  /** Add a meta membership or replace a project board's sole folder atomically. */
  async linkProjectReleasing(id: TaskProjectId, paseoProjectId: PaseoProjectId, release: Release): Promise<Releasing<Project>> {
    return this.transaction((db) => {
      linkFolder(db, id, paseoProjectId);
      return finishLinkChange(db, id, release);
    }, release.dryRun);
  }

  /** Only a meta board can be left without a folder. */
  async unlinkProjectReleasing(id: TaskProjectId, paseoProjectId: PaseoProjectId, release: Release): Promise<Releasing<Project>> {
    return this.transaction((db) => {
      const board = activeProject(readProjects(db), id);
      if (board.kind !== "meta") throw new Error("A project board needs one Paseo project. Replace its folder instead.");
      const removed = db.prepare("DELETE FROM board_links WHERE board_id=? AND paseo_project_id=?").run(id, paseoProjectId);
      if (!removed.changes) throw new Error("This folder is not linked to this board.");
      return finishLinkChange(db, id, release);
    }, release.dryRun);
  }

  /** A preference changes only creation, never a session's access. */
  async setDefaultBoard(folder: PaseoProjectId, id: TaskProjectId | null): Promise<void> {
    this.transaction((db) => {
      if (id !== null) {
        const board = activeProject(readProjects(db), id);
        if (board.kind !== "meta" || !board.links.some((link) => link.paseoProjectId === folder))
          throw new Error("Choose an associated meta board.");
      }
      db.prepare("UPDATE board_links SET is_default=0 WHERE paseo_project_id=? AND is_default=1 AND board_id IS NOT ?").run(folder, id);
      if (id !== null)
        db.prepare("UPDATE board_links SET is_default=1 WHERE paseo_project_id=? AND board_id=? AND is_default=0").run(folder, id);
    });
  }

  /**
   * Brings the links' last-known names and root paths up to date with Paseo's project list. Links
   * to Paseo projects the list lacks keep what they have. Writes, and so pushes, only when a link
   * differs.
   */
  async refreshLinks(paseoProjects: readonly PaseoProject[]): Promise<void> {
    const listed = new Map(paseoProjects.map((project) => [project.id, project]));
    const outdated = (projects: readonly Project[]) =>
      projects
        .flatMap((project) => project.links)
        .flatMap((link) => {
          const now = listed.get(link.paseoProjectId);
          return now && (now.name !== link.name || now.rootPath !== link.rootPath) ? [now] : [];
        });
    // Read first: nearly every call finds nothing to do, and a write would take the write lock.
    if (outdated(this.read(readProjects)).length === 0) return;
    this.transaction((db) => {
      const update = db.prepare("UPDATE board_links SET name = ?, root_path = ? WHERE paseo_project_id = ?");
      for (const now of outdated(readProjects(db))) update.run(now.name, now.rootPath, now.id);
    });
  }

  /**
   * The editor's unsaved draft for an item or a project's new item. Drafts are not item changes:
   * they write no history and are not pushed, so typing does not resend the board to every app.
   */
  async draft(scope: DraftScope): Promise<Draft | null> {
    return readDraft(this.connection(), scope);
  }

  /** Throws for a new-item draft of a project that does not exist: a draft cannot stand in for one. */
  async saveDraft(scope: DraftScope, fields: FormFields, baseUpdatedAt: string | null): Promise<void> {
    if ("projectId" in scope) projectById(this.read(readProjects), scope.projectId);
    writeDraft(this.connection(), scope, fields, baseUpdatedAt, now());
  }

  async clearDraft(scope: DraftScope): Promise<void> {
    deleteDraft(this.connection(), scope);
  }

  /** Calls `listener` with the snapshot after each change, also one to an archived item only. */
  onChange(listener: (snapshot: Snapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private connection(): DatabaseSync {
    if (this.db) return this.db;
    if (this.closed) throw new Error("The task store was closed by a plugin reload; retry the request.");
    this.db = openDatabase(this.files);
    this.backup(new Date());
    return this.db;
  }

  /** Runs a read in one transaction, so a concurrent `sqlite3` edit is seen whole. */
  private read<T>(query: (db: DatabaseSync) => T): T {
    const db = this.connection();
    db.exec("BEGIN");
    try {
      return query(db);
    } finally {
      db.exec("COMMIT");
    }
  }

  /**
   * Runs `apply` as one write transaction; tells the listeners when it changed anything. A dry run
   * rolls back what `apply` wrote and returns its result, so a preview is what the change would do.
   */
  private transaction<T>(apply: (db: DatabaseSync) => T, dryRun = false): T {
    const db = this.connection();
    const before = totalChanges(db);
    db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = apply(db);
      db.exec(dryRun ? "ROLLBACK" : "COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
    if (!dryRun && totalChanges(db) !== before) {
      const snapshot = this.read(readSnapshot);
      for (const listener of this.listeners) listener(snapshot);
    }
    return result;
  }
}

const now = () => new Date().toISOString();

/** A new project's id: the taskbook's own, never a Paseo project id. */
const newProjectId = (): TaskProjectId => taskProjectIdSchema.parse(`tp_${randomBytes(6).toString("hex")}`);

// --- Opening -------------------------------------------------------------------------------

function openDatabase(files: StoreFiles): DatabaseSync {
  mkdirSync(dirname(files.database), { recursive: true });
  if (!existsSync(files.database)) createDatabase(files);
  const db = new DatabaseSync(files.database, { timeout: BUSY_TIMEOUT_MS });
  try {
    configure(db);
    // A schema upgrade rewrites stored data, so the database as it was is copied first, once.
    const version = schemaVersion(db);
    if (version > 0 && version < MIGRATIONS.length) backupBeforeUpgrade(db, files.backups, version);
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function configure(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
}

/**
 * Builds a new database, without projects, under a temporary name, then moves it into place. A
 * failure leaves nothing behind, and the next open tries again.
 */
function createDatabase(files: StoreFiles): void {
  const temp = `${files.database}.new`;
  removeDatabase(temp);
  const db = new DatabaseSync(temp);
  try {
    configure(db);
    migrate(db);
  } catch (err) {
    db.close();
    removeDatabase(temp);
    throw err;
  }
  // Closing checkpoints the WAL into the file, so renaming the file alone moves everything.
  db.close();
  renameSync(temp, files.database);
}

function removeDatabase(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

// --- Reading -------------------------------------------------------------------------------

interface State {
  /** By name. */
  projects: Project[];
  /** By id. */
  tasks: Task[];
}

// `boards` is the projects table and `board_id` a project's id: the names are from before task projects.
const boardRow = z.object({
  kind: boardKindSchema,
  id: taskProjectIdSchema,
  name: z.string(),
  key: z.string(),
  next_task: z.number(),
  next_note: z.number(),
  default_access_all: z.number(),
  archived_at: z.string().nullable(),
});
const boardDefaultRow = z.object({ board_id: taskProjectIdSchema, target_board_id: taskProjectIdSchema });
const formerKeyRow = z.object({ board_id: z.string(), key: z.string() });
const boardLinkRow = z.object({
  is_default: z.number(),
  paseo_project_id: paseoProjectIdSchema,
  board_id: z.string(),
  name: z.string().nullable(),
  root_path: z.string().nullable(),
});
const placeRow = z.object({ item_id: z.number(), board_id: taskProjectIdSchema, number: z.number() });
const linkRow = z.object({ note_id: z.number(), item_id: z.number() });
const itemRow = z.object({
  id: z.number(),
  kind: kindSchema,
  board_id: taskProjectIdSchema,
  number: z.number(),
  parent_id: z.number().nullable(),
  title: z.string(),
  description: z.string(),
  status: itemStatusSchema,
  assignee_agent_id: z.string().nullable(),
  assignee_title: z.string().nullable(),
  released_from: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  archived_at: z.string().nullable(),
});
const eventRow = z.object({
  id: z.number(),
  item_id: z.number(),
  at: z.string(),
  actor: z.string(),
  actor_title: z.string().nullable(),
  type: z.enum(EVENT_TYPES),
  changes: z.string(),
});
const attachmentRow = z.object({
  id: z.number(),
  item_id: z.number(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  sha256: z.string(),
  has_thumbnail: z.number(),
  added_by: z.string(),
  added_by_title: z.string().nullable(),
  added_at: z.string(),
});
const grantRow = z.object({
  agent_id: z.string(),
  mode: z.enum(["default", "custom", "all"]),
  inherited_from: z.string().nullable(),
});
const addedRow = z.object({ agent_id: z.string(), board_id: taskProjectIdSchema });
const holderRow = z.object({ assignee_agent_id: z.string() });
const idRow = z.object({ id: z.number() });
const thumbnailRow = z.object({
  item_id: z.number(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  thumbnail: z.string().nullable(),
});

function rows<T>(db: DatabaseSync, schema: z.ZodType<T>, sql: string, ...params: SQLInputValue[]): T[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => schema.parse(row));
}

/** Every project with its former keys, links and default access, by name, archived ones too. */
function readProjects(db: DatabaseSync): Project[] {
  const byId = new Map<string, Project>();
  for (const row of rows(db, boardRow, "SELECT id, kind, name, key, next_task, next_note, default_access_all, archived_at FROM boards")) {
    byId.set(row.id, {
      kind: row.kind,
      id: row.id,
      name: row.name,
      key: row.key,
      formerKeys: [],
      next: row.next_task,
      nextNote: row.next_note,
      links: [],
      defaultAccess: row.default_access_all === 1 ? { all: true } : { all: false, added: [] },
      archivedAt: row.archived_at,
    });
  }
  for (const row of rows(db, formerKeyRow, "SELECT board_id, key FROM board_former_keys ORDER BY board_id, position")) {
    byId.get(row.board_id)?.formerKeys.push(row.key);
  }
  const linkSql = "SELECT paseo_project_id, board_id, name, root_path, is_default FROM board_links ORDER BY rowid";
  for (const row of rows(db, boardLinkRow, linkSql)) {
    byId.get(row.board_id)?.links.push({
      ...(row.is_default ? { isDefault: true as const } : {}),
      paseoProjectId: row.paseo_project_id,
      name: row.name,
      rootPath: row.root_path,
    });
  }
  const defaultSql = "SELECT board_id, target_board_id FROM board_default_projects ORDER BY rowid";
  for (const row of rows(db, boardDefaultRow, defaultSql)) {
    const project = byId.get(row.board_id);
    if (project && !project.defaultAccess.all && row.target_board_id !== row.board_id) {
      project.defaultAccess.added.push(row.target_board_id);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function readState(db: DatabaseSync): State {
  const projects = readProjects(db);
  const byId = new Map(projects.map((project) => [project.id, project]));
  const places = new Map<number, Task["formerPlaces"]>();
  const placeSql = "SELECT item_id, board_id, number FROM item_former_places ORDER BY item_id, position";
  for (const row of rows(db, placeRow, placeSql)) {
    const list = places.get(row.item_id) ?? [];
    list.push({ projectId: row.board_id, number: row.number });
    places.set(row.item_id, list);
  }
  const produced = new Map<number, number[]>();
  for (const row of rows(db, linkRow, "SELECT note_id, item_id FROM item_links ORDER BY note_id, created_at, item_id")) {
    const list = produced.get(row.note_id) ?? [];
    list.push(row.item_id);
    produced.set(row.note_id, list);
  }
  const attachments = readAttachments(db);
  const keyOf = (projectId: TaskProjectId, series: Series, number: number) => formatKey(byId.get(projectId)?.key ?? "?", series, number);
  const itemSql = `SELECT id, kind, board_id, number, parent_id, title, description, status, assignee_agent_id,
      assignee_title, released_from, created_at, updated_at, archived_at FROM items ORDER BY id`;
  const tasks = rows(db, itemRow, itemSql).map((row): Task => {
    const formerPlaces = places.get(row.id) ?? [];
    const series = seriesOf(row.kind);
    return {
      id: row.id,
      kind: row.kind,
      key: keyOf(row.board_id, series, row.number),
      number: row.number,
      formerPlaces,
      formerKeys: formerPlaces.map((place) => keyOf(place.projectId, series, place.number)),
      title: row.title,
      description: row.description,
      status: row.status,
      projectId: row.board_id,
      projectName: byId.get(row.board_id)?.name ?? "?",
      parentId: row.parent_id,
      produced: produced.get(row.id) ?? [],
      assignee: row.assignee_agent_id ? { agentId: row.assignee_agent_id, title: row.assignee_title } : null,
      releasedFrom: row.released_from,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      attachments: attachments.get(row.id) ?? [],
      archivedAt: row.archived_at,
      progress: null,
    };
  });
  // Archived items still participate, but archived boards are out of reach until restored.
  const visible = inReach({ projects, tasks }).tasks;
  return { projects, tasks: tasks.map((item) => (item.kind === "epic" ? { ...item, progress: progressOf(item, visible) } : item)) };
}

/**
 * Sessions' stored access from their `session_grants` rows (`mode`: `'default'`, `'custom'`,
 * `'all'`) and their added projects, in the order they were added. A session with `'default'` or
 * `'all'` has no added projects that count.
 */
function accessesOf(grants: readonly z.infer<typeof grantRow>[], added: readonly z.infer<typeof addedRow>[]): Map<string, StoredAccess> {
  const accesses = new Map<string, StoredAccess>();
  for (const row of grants) {
    const access: StoredSessionAccess = row.mode === "default" ? "default" : row.mode === "all" ? { all: true } : { all: false, added: [] };
    accesses.set(row.agent_id, { set: true, access });
  }
  for (const row of added) {
    const entry = accesses.get(row.agent_id) ?? { set: false, access: { all: false, added: [] } };
    if (entry.access !== "default" && !entry.access.all) entry.access.added.push(row.board_id);
    accesses.set(row.agent_id, entry);
  }
  return accesses;
}

const GRANTS_SQL = "SELECT agent_id, mode, inherited_from FROM session_grants";
const ADDED_SQL = "SELECT agent_id, board_id FROM session_added_projects";

/** The session's stored access choice and whether it was set. */
function readAccess(db: DatabaseSync, agentId: string): StoredAccess {
  const grants = rows(db, grantRow, `${GRANTS_SQL} WHERE agent_id = ?`, agentId);
  const added = rows(db, addedRow, `${ADDED_SQL} WHERE agent_id = ? ORDER BY rowid`, agentId);
  return accessesOf(grants, added).get(agentId) ?? { set: false, access: "default" };
}

/** The agent ids of the sessions that hold items, by id. */
function readHolders(db: DatabaseSync): string[] {
  const sql = "SELECT DISTINCT assignee_agent_id FROM items WHERE assignee_agent_id IS NOT NULL ORDER BY assignee_agent_id";
  return rows(db, holderRow, sql).map((row) => row.assignee_agent_id);
}

/** What the apps are pushed: the board, and the explicit access override of every session not in `"default"` mode. */
function readSnapshot(db: DatabaseSync): Snapshot {
  const accesses = accessesOf(rows(db, grantRow, GRANTS_SQL), rows(db, addedRow, `${ADDED_SQL} ORDER BY rowid`));
  const overridden = [...accesses]
    .flatMap(([agentId, { access }]) => (access === "default" ? [] : ([[agentId, access]] as const)))
    .sort(([a], [b]) => a.localeCompare(b));
  return { ...onBoard(readState(db)), sessionAccess: Object.fromEntries(overridden) };
}

/** Attachments by item, oldest first; only the one with `attachmentId` when given. Previews are left out. */
function readAttachments(db: DatabaseSync, attachmentId?: number): Map<number, Attachment[]> {
  const sql = `SELECT id, item_id, name, mime, size, sha256, thumbnail IS NOT NULL AS has_thumbnail, added_by, added_by_title, added_at
    FROM attachments ${attachmentId === undefined ? "" : "WHERE id = ?"} ORDER BY item_id, id`;
  const params = attachmentId === undefined ? [] : [attachmentId];
  const byItem = new Map<number, Attachment[]>();
  for (const row of rows(db, attachmentRow, sql, ...params)) {
    const list = byItem.get(row.item_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256,
      addedBy: actorOf(row.added_by, row.added_by_title),
      addedAt: row.added_at,
      thumbnail: row.has_thumbnail === 1,
    });
    byItem.set(row.item_id, list);
  }
  return byItem;
}

/** The task's events, newest first. */
function readEvents(db: DatabaseSync, id: number): TaskEvent[] {
  const sql = "SELECT id, item_id, at, actor, actor_title, type, changes FROM events WHERE item_id = ? ORDER BY id DESC";
  return rows(db, eventRow, sql, id).map(
    (row): TaskEvent => ({
      id: row.id,
      taskId: row.item_id,
      at: row.at,
      actor: actorOf(row.actor, row.actor_title),
      type: row.type,
      changes: changesSchema.parse(JSON.parse(row.changes)),
    }),
  );
}

function actorOf(actor: string, title: string | null): Actor {
  if (actor === "user" || actor === "system") return { kind: actor };
  return { kind: "agent", agentId: actor, title };
}

/**
 * The state without the items of archived projects: what every read that lists items or hands one
 * out shows, for the apps and for agents. The projects stay, archived ones too.
 */
function inReach(state: State): State {
  const archived = new Set(state.projects.filter((project) => project.archivedAt !== null).map((project) => project.id));
  return archived.size === 0 ? state : { projects: state.projects, tasks: state.tasks.filter((item) => !archived.has(item.projectId)) };
}

/**
 * The snapshot's board: archived items stay out, so the push does not grow with them. Only the
 * archived epics of tasks on the board go along, by key and title. An archived project's items
 * stay out too, counted instead.
 */
function onBoard(state: State): Omit<Snapshot, "sessionAccess"> {
  const shown = inReach(state).tasks;
  const tasks = shown.filter((item) => item.archivedAt === null).sort(byRecent);
  const parents = new Set(tasks.map((item) => item.parentId));
  const archivedEpics = shown.filter((item) => item.archivedAt !== null && parents.has(item.id)).map(refOf);
  const archivedProjects = state.projects
    .filter((project) => project.archivedAt !== null)
    .map((project) => {
      const items = state.tasks.filter((item) => item.projectId === project.id);
      const archived = items.filter((item) => item.archivedAt !== null).length;
      return { projectId: project.id, onBoard: items.length - archived, archived };
    });
  return { tasks, projects: state.projects, archivedEpics, archivedProjects };
}

function find(state: State, id: number): Task {
  const task = state.tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error(`Item ${id} does not exist`);
  return task;
}

/** Throws `ArchivedProjectError` when the item's project is archived; `key` is what the caller named the item by. */
function reachable(state: State, task: Task, key: string): void {
  const project = projectById(state.projects, task.projectId);
  if (project.archivedAt !== null) throw new ArchivedProjectError(project, key);
}

/**
 * Throws when a user or an agent may not change or take the item: `ArchivedProjectError` when its
 * project is archived, `ArchivedItemError` when the item is. Every such change passes here, except
 * the user's Archive, Restore and delete, which pass `reachable` alone. What the plugin does itself
 * passes neither and applies to archived items, which stay archived: a session's release and
 * handoff, a project's archive, and an epic leaving its tasks.
 */
function writable(state: State, task: Task, key: string): void {
  reachable(state, task, key);
  if (task.archivedAt !== null) throw new ArchivedItemError(key);
}

/** The item with this id, for a change to it. Throws when there is none, or it or its project is archived. */
function changeable(state: State, id: number): Task {
  const task = find(state, id);
  writable(state, task, task.key);
  return task;
}

/** The item with this id, to archive or restore it. Throws when there is none, or its project is archived. */
function reachableItem(state: State, id: number): Task {
  const task = find(state, id);
  reachable(state, task, task.key);
  return task;
}

function taskById(db: DatabaseSync, id: number): Task {
  return find(readState(db), id);
}

/** The project with this id. Throws when there is none: no call creates a project by naming one. */
function projectById(projects: readonly Project[], id: TaskProjectId): Project {
  const project = projects.find((candidate) => candidate.id === id);
  if (!project) throw new Error(`Project ${id} does not exist.`);
  return project;
}

/** The project with this id, for a new item in it or a move into it. Throws when there is none, or it is archived. */
function activeProject(projects: readonly Project[], id: TaskProjectId): Project {
  const project = projectById(projects, id);
  if (project.archivedAt !== null) throw new ArchivedProjectError(project, null);
  return project;
}

/** `text` as a key no other project uses or used; throws otherwise. */
function freeKey(text: string, taken: ReadonlySet<string>): string {
  const key = cleanKey(text);
  if (!key) throw new Error(`"${text}" is not a valid key: use 1 to 10 letters and digits, starting with a letter.`);
  if (taken.has(key)) throw new Error(`The key ${key} is already used by another project.`);
  return key;
}

/** Membership is additive. Only replacing a project board's folder removes a link. */
function linkFolder(db: DatabaseSync, id: TaskProjectId, folder: PaseoProjectId): void {
  const boards = readProjects(db);
  const board = activeProject(boards, id);
  if (board.links.some((link) => link.paseoProjectId === folder)) return;
  if (board.kind === "project") {
    const home = projectOfPaseo(boards, folder);
    if (home.kind === "linked" || home.kind === "archived")
      throw new Error(`This folder already has a project board (${home.project.name}).`);
    db.prepare("DELETE FROM board_links WHERE board_id=?").run(id);
  }
  const known = boards.flatMap((candidate) => candidate.links).find((link) => link.paseoProjectId === folder);
  db.prepare("INSERT INTO board_links (paseo_project_id,board_id,name,root_path) VALUES (?,?,?,?)").run(
    folder,
    id,
    known?.name ?? null,
    known?.rootPath ?? null,
  );
}

/** `text` trimmed, as a name the project `self` (null for a new one) may have; throws otherwise. */
function validName(projects: readonly Project[], text: string, self: TaskProjectId | null): string {
  const others = projects.filter((project) => project.id !== self).map((project) => project.name);
  const problem = nameProblem(text, others);
  if (problem) throw new Error(problem);
  return text.trim();
}

function totalChanges(db: DatabaseSync): number {
  return Number(db.prepare("SELECT total_changes() AS n").get()?.n);
}

// --- Writing -------------------------------------------------------------------------------

/** A new project, linked to `input.paseoProjectId` when given (see `TaskStore.createProject`). */
function newProject(db: DatabaseSync, input: NewProject): Project {
  const projects = readProjects(db);
  const name = validName(projects, input.name, null);
  const taken = takenKeys(projects, null);
  const key = input.key === undefined ? suggestKey(name, taken) : freeKey(input.key, taken);
  const id = newProjectId();
  const kind = input.kind ?? (input.paseoProjectId === undefined ? "meta" : "project");
  if (kind === "project" && input.paseoProjectId === undefined) throw new Error("Choose a Paseo project for this project board.");
  db.prepare("INSERT INTO boards (id, name, key, kind) VALUES (?, ?, ?, ?)").run(id, name, key, kind);
  if (input.paseoProjectId !== undefined) linkFolder(db, id, input.paseoProjectId);
  return projectById(readProjects(db), id);
}

/** Recheck only relationships touching the changed board. Release reads the post-detach state. */
function finishLinkChange(db: DatabaseSync, id: TaskProjectId, release: Release): Releasing<Project> {
  const state = readState(db);
  const detached: DetachedTask[] = [];
  const at = now();
  const byId = new Map(state.tasks.map((task) => [task.id, task]));
  for (const child of state.tasks) {
    if (child.parentId === null) continue;
    const epic = byId.get(child.parentId);
    if (!epic || (child.projectId !== id && epic.projectId !== id) || canParent(state.projects, epic.projectId, child.projectId)) continue;
    detached.push({ key: child.key, epic: epic.key });
    commit(db, child, { ...child, parentId: null }, { type: "updated", actor: release.actor, at });
  }
  if (!release.dryRun && detached.some(({ key, epic }) => !release.confirmed?.some((pair) => pair.key === key && pair.epic === epic))) {
    throw new Error("Epic relationships changed. Preview the affected tasks again.");
  }
  return { ...releasingForAll(db, projectById(state.projects, id), release), detached };
}

/**
 * Active target project ids covered by `access`: null for `all`, else the non-archived ids in `added`.
 */
function activeDefaultTargetIds(access: SessionAccess, projects: readonly Project[]): TaskProjectId[] | null {
  if (access.all) return null;
  const active = new Set(activeProjects(projects).map((project) => project.id));
  return access.added.filter((id) => active.has(id));
}

/**
 * Finds `"default"` holders that currently hold an item in a project matching `isAffectedProject`,
 * verifies `release.places` has every candidate (throwing `NeedsHolderPlaces` before any SQLite
 * mutation), and returns only those whose resolved folder is linked to `project`.
 */
function affectedDefaultHolders(
  db: DatabaseSync,
  state: State,
  project: Project,
  isAffectedProject: (projectId: TaskProjectId) => boolean,
  release: Release | undefined,
): string[] {
  const holders = new Set<string>();
  for (const task of state.tasks) {
    const holder = task.assignee?.agentId;
    if (holder !== undefined && isAffectedProject(task.projectId)) holders.add(holder);
  }
  const candidates = [...holders].filter((agentId) => readAccess(db, agentId).access === "default").sort();
  if (candidates.length === 0) return [];
  if (!release) throw new NeedsHolderPlaces(candidates);
  const missing = candidates.filter((agentId) => !release.places.has(agentId));
  if (missing.length > 0) throw new NeedsHolderPlaces(missing);
  const linkedFolders = new Set(project.links.map((link) => link.paseoProjectId));
  return candidates.filter((agentId) => {
    const place = release.places.get(agentId);
    return place?.kind === "folder" && place.paseoProjectId !== null && linkedFolders.has(place.paseoProjectId);
  });
}

/**
 * Archives a project inside an open transaction: validates and resolves any affected `"default"`
 * holders before mutating SQLite, releases all items in the project as `released` events, sets
 * `archived_at`, and releases cross-project items held by those `"default"` sessions as `revoked`.
 */
function archiveProjectInTx(db: DatabaseSync, id: TaskProjectId, actor: Actor, release: Release | undefined): Releasing<Project> {
  const state = readState(db);
  const project = projectById(state.projects, id);
  if (project.archivedAt !== null) throw new Error(`${project.name} is archived already.`);
  let affected: string[] = [];
  if (project.links.length > 0 && isWidened(project.defaultAccess)) {
    const activeTargets = activeDefaultTargetIds(project.defaultAccess, state.projects);
    const isCoveredOther = (projectId: TaskProjectId) => projectId !== id && (activeTargets === null || activeTargets.includes(projectId));
    affected = affectedDefaultHolders(db, state, project, isCoveredOther, release);
  }
  const at = now();
  for (const task of state.tasks) {
    if (task.projectId !== id || (task.assignee === null && task.releasedFrom === null)) continue;
    commit(db, task, { ...task, assignee: null, releasedFrom: null }, { type: "released", actor, at, keepUpdatedAt: true });
  }
  db.prepare("UPDATE boards SET archived_at = ? WHERE id = ?").run(at, id);
  const released = affected.length > 0 && release ? releaseOutside(db, affected, release) : [];
  return { result: projectById(readProjects(db), id), released };
}

/**
 * Writes the user's setting of a session's access (see `TaskStore.setAccess`): the `session_grants`
 * row, no longer inherited, and exactly the mode and added projects asked for.
 */
function writeAccess(db: DatabaseSync, agentId: string, access: StoredSessionAccess): void {
  const projects = readProjects(db);
  const current = readAccess(db, agentId);
  const had = current.access === "default" || current.access.all ? [] : current.access.added;
  const [row] = rows(db, grantRow, `${GRANTS_SQL} WHERE agent_id = ?`, agentId);
  if (access === "default") {
    const unchanged = row?.mode === "default" && row.inherited_from === null && had.length === 0;
    if (unchanged) return;
    db.prepare(
      `INSERT INTO session_grants (agent_id, mode, inherited_from, set_at) VALUES (?, 'default', NULL, ?)
       ON CONFLICT (agent_id) DO UPDATE SET mode = 'default', inherited_from = NULL, set_at = excluded.set_at`,
    ).run(agentId, now());
    db.prepare("DELETE FROM session_added_projects WHERE agent_id = ?").run(agentId);
    return;
  }
  const added = access.all ? [] : [...new Set(access.added)];
  for (const id of added) {
    const project = projectById(projects, id);
    if (project.archivedAt !== null && !had.includes(id)) throw new ArchivedProjectError(project, null);
  }
  const mode = access.all ? "all" : "custom";
  const unchanged =
    row?.mode === mode && row.inherited_from === null && had.length === added.length && had.every((id) => added.includes(id));
  if (unchanged) return;
  db.prepare(
    `INSERT INTO session_grants (agent_id, mode, inherited_from, set_at) VALUES (?, ?, NULL, ?)
     ON CONFLICT (agent_id) DO UPDATE SET mode = excluded.mode, inherited_from = NULL, set_at = excluded.set_at`,
  ).run(agentId, mode, now());
  db.prepare("DELETE FROM session_added_projects WHERE agent_id = ? AND board_id NOT IN (SELECT value FROM json_each(?))").run(
    agentId,
    JSON.stringify(added),
  );
  addProjects(db, agentId, added);
}

/**
 * Adds `project` to the session's access when its effective access does not cover it with the
 * session where `place` says (see `TaskStore.claim` and `TaskStore.inherit`); returns the project
 * when it was added, else null. For a `"default"` session, materializes the project's active
 * default targets alongside `project` into an override so no hidden hybrid state exists; with
 * `strictPlace`, refuses a null `place` when a meta membership or extra grant could be lost
 * so an unknown project default is never silently stripped.
 */
function widenTo(
  db: DatabaseSync,
  state: State,
  agentId: string,
  project: Project,
  place: HolderPlace | null,
  options?: { strictPlace?: boolean },
): Project | null {
  const current = readAccess(db, agentId);
  if (current.access === "default" && place === null && options?.strictPlace) {
    const anyWidened = activeProjects(state.projects).some(
      (candidate) => candidate.links.length > 0 && (candidate.kind === "meta" || isWidened(candidate.defaultAccess)),
    );
    if (anyWidened) {
      throw new Error("Could not verify this session's project from Paseo to widen its access; try /ptask again.");
    }
  }
  const own: ProjectResolution = place?.kind === "folder" ? projectOfPaseo(state.projects, place.paseoProjectId) : { kind: "none" };
  const effective = effectiveAccess(current.access, own, state.projects);
  if (accessCovers(effective, own, project)) return null;
  if (current.access === "default") {
    const materialized = effective.all ? [project.id] : [...effective.added, project.id];
    if (current.set) db.prepare("UPDATE session_grants SET mode = 'custom', set_at = ? WHERE agent_id = ?").run(now(), agentId);
    addProjects(db, agentId, materialized);
  } else {
    addProjects(db, agentId, [project.id]);
  }
  return project;
}

/** Adds projects to a session's access; those it has stay as they are. */
function addProjects(db: DatabaseSync, agentId: string, projectIds: readonly TaskProjectId[]): void {
  const insert = db.prepare("INSERT OR IGNORE INTO session_added_projects (agent_id, board_id) VALUES (?, ?)");
  for (const id of projectIds) insert.run(agentId, id);
}

/**
 * The items `holders` hold, archived ones too, that fall outside their holder's effective access
 * when each holder is where `places` says: every item of a holder Paseo no longer knows, else those
 * in a project the effective access does not cover, with the holder's own project mapped through
 * the links in `state`. Throws, naming the session, when a holder that holds one of them has no place.
 */
function outsideAccess(
  state: State,
  holders: ReadonlySet<string>,
  places: HolderPlaces,
  accessOf: (agentId: string) => StoredSessionAccess,
): Task[] {
  return state.tasks.filter((task) => {
    const holder = task.assignee?.agentId;
    if (holder === undefined || !holders.has(holder)) return false;
    const place = places.get(holder);
    if (place === undefined)
      throw new Error(`The session ${holder} holds ${task.key}, but where it is was not resolved; nothing was changed.`);
    if (place.kind === "gone") return true;
    const own = projectOfPaseo(state.projects, place.paseoProjectId);
    const effective = effectiveAccess(accessOf(holder), own, state.projects);
    return !accessCovers(effective, own, projectById(state.projects, task.projectId));
  });
}

/**
 * Releases what `outsideAccess` finds for `holders` as the database is now, inside the change that
 * caused it, as `revoked` events that leave `releasedFrom` null, so no successor inherits the item.
 * Through `commit`, so archived items are released and stay archived. Returns them as they were held.
 */
function releaseOutside(db: DatabaseSync, holders: Iterable<string>, { places, actor }: Release): Task[] {
  const lost = outsideAccess(readState(db), new Set(holders), places, (agentId) => readAccess(db, agentId).access);
  const at = now();
  for (const task of lost) {
    commit(db, task, { ...task, assignee: null, releasedFrom: null }, { type: "revoked", actor, at, keepUpdatedAt: true });
  }
  return lost;
}

/** A change to links: any holder can be in the folder, so every holder's items are checked. */
function releasingForAll<T>(db: DatabaseSync, result: T, release: Release): Releasing<T> {
  return { result, released: releaseOutside(db, readHolders(db), release) };
}

/** Takes the next number in a series of an existing project. */
function allocate(db: DatabaseSync, projectId: TaskProjectId, series: Series): number {
  const counter = series === "note" ? "next_note" : "next_task";
  const row = db.prepare(`UPDATE boards SET ${counter} = ${counter} + 1 WHERE id = ? RETURNING ${counter} - 1 AS number`).get(projectId);
  if (!row) throw new Error(`Project ${projectId} disappeared while an item was numbered.`);
  return Number(row.number);
}

const article = (kind: Task["kind"]) => (kind === "epic" ? "an epic" : `a ${kind}`);

/** Why `item`'s epic is not allowed; null when it has none or a valid one. */
function parentProblem(state: State, item: Task, previous: Task | null): string | null {
  if (item.parentId === null) return null;
  if (item.kind !== "task") return `Only tasks belong to an epic; ${item.key || "this item"} is ${article(item.kind)}.`;
  const parent = state.tasks.find((candidate) => candidate.id === item.parentId);
  if (!parent) return `Epic ${item.parentId} does not exist.`;
  if (previous?.parentId !== item.parentId && projectById(state.projects, parent.projectId).archivedAt !== null)
    return "This epic belongs to an archived board. Choose another epic or restore the board.";
  if (parent.kind !== "epic") return `${parent.key} is ${article(parent.kind)}, not an epic; only epics hold tasks.`;
  // An epic turning into a task still reads as an epic in `state`.
  if (item.parentId === item.id) return `${item.key} cannot be its own epic.`;
  if (!canParent(state.projects, parent.projectId, item.projectId)) {
    return `${parent.key} is in another project. Choose an epic on this board or an associated meta board.`;
  }
  return null;
}

/**
 * Throws when `after` breaks a rule SQLite does not check: statuses per kind, a note stays a note,
 * an eligible epic only for tasks, an epic with tasks stays an epic, links only from a
 * note to tasks and epics. `before` is null for a new item.
 */
function validate(state: State, before: Task | null, after: Task): void {
  const name = after.key || `The new ${after.kind}`;
  if (before && before.kind !== after.kind && (before.kind === "note" || after.kind === "note")) {
    throw new Error(`${before.key} is ${article(before.kind)} and stays one; only tasks and epics turn into each other.`);
  }
  if (!statusesOf(after.kind).includes(after.status)) {
    throw new Error(`"${after.status}" is not a status of ${article(after.kind)}; use one of ${statusesOf(after.kind).join(", ")}.`);
  }
  const parent = parentProblem(state, after, before);
  if (parent) throw new Error(parent);
  if (before?.kind === "epic" && after.kind !== "epic") {
    const children = childrenOf(before, state.tasks);
    if (children.some((child) => projectById(state.projects, child.projectId).archivedAt !== null)) {
      throw new Error(`${before.key} has tasks in an archived board. Restore the board and remove the tasks from this epic first.`);
    }
    if (children.length > 0) {
      throw new Error(`${before.key} is the epic of ${children.map((child) => child.key).join(", ")}; remove them from it first.`);
    }
  }
  if (after.produced.length > 0 && after.kind !== "note")
    throw new Error(`Only notes link to items they produced; ${name} is ${article(after.kind)}.`);
  for (const id of after.produced) {
    const target = state.tasks.find((candidate) => candidate.id === id);
    if (!target) throw new Error(`Item ${id} does not exist.`);
    if (target.kind === "note") throw new Error(`${target.key} is a note; a note links to the tasks and epics it produced.`);
  }
}

/**
 * Changes the fields `patch` names (see `TaskStore.update`) and returns the item as it is afterwards.
 */
function updateItem(
  db: DatabaseSync,
  id: number,
  patch: z.infer<typeof updatePatch>,
  actor: Actor,
  options: Pick<UpdateOptions, "assignment" | "addProduced" | "canDetach"> = {},
): Task {
  const state = readState(db);
  const before = changeable(state, id);
  const { assignment, addProduced } = options;
  if (assignment?.assignee && !assignment.takeover && before.assignee && before.assignee.agentId !== assignment.assignee.agentId) {
    throw new HeldError(before);
  }
  const at = now();
  const project = activeProject(state.projects, patch.projectId ?? before.projectId);
  const moved = project.id !== before.projectId;
  const kind = patch.kind ?? before.kind;
  const keepsParent =
    kind === "task" &&
    before.parentId !== null &&
    (!moved || canParent(state.projects, find(state, before.parentId).projectId, project.id));
  const baseProduced = patch.produced ?? before.produced;
  const produced =
    patch.produced === undefined && addProduced === undefined ? before.produced : [...new Set([...baseProduced, ...(addProduced ?? [])])];
  const after: Task = {
    ...before,
    kind,
    title: patch.title === undefined ? before.title : patch.title.trim(),
    description: patch.description ?? before.description,
    status: patch.status ?? before.status,
    parentId: patch.parentId !== undefined ? patch.parentId : keepsParent ? before.parentId : null,
    produced,
    projectId: project.id,
    projectName: project.name,
    assignee: assignment === undefined ? before.assignee : assignment.assignee,
    releasedFrom: assignment === undefined ? before.releasedFrom : null,
  };
  validate(state, before, after);
  if (moved) {
    // A move: a new number in the target project; the old place keeps finding the item.
    after.number = allocate(db, project.id, seriesOf(kind));
    if (before.kind === "epic") unparentChildren(db, state, before, actor, at, project.id, options.canDetach);
  }
  const onlyAssign =
    assignment !== undefined && Object.keys(diff(before, after)).every((field) => field === "assignee" || field === "releasedFrom");
  commit(db, before, after, { type: onlyAssign ? "assigned" : "updated", actor, at });
  return taskById(db, id);
}

function archiveManually(db: DatabaseSync, before: Task, actor: Actor, at: string): void {
  if (before.archivedAt !== null) throw new Error(`${before.key} is archived already.`);
  const after = { ...before, archivedAt: at, assignee: null, releasedFrom: null };
  commit(db, before, after, { type: "archived", actor, at, keepUpdatedAt: true });
}

/** Keep valid cross-board children on a move. Deletion invalidates every relationship. */
function unparentChildren(
  db: DatabaseSync,
  state: State,
  epic: Task,
  actor: Actor,
  at: string,
  destination: TaskProjectId | null,
  canDetach?: (task: Task) => boolean,
): void {
  for (const child of childrenOf(epic, state.tasks)) {
    if (destination !== null && canParent(state.projects, destination, child.projectId)) continue;
    if (actor.kind === "agent" && (projectById(state.projects, child.projectId).archivedAt !== null || (canDetach && !canDetach(child)))) {
      throw new Error("This would detach tasks outside this session's access. Ask the user to change the epic in the app.");
    }
    commit(db, child, { ...child, parentId: null }, { type: "updated", actor, at });
  }
}

interface Change {
  type: EventType;
  actor: Actor;
  at: string;
  /**
   * A session's archive and handoff change only the assignment, and archiving or restoring an item
   * only takes it off the board or puts it back; they leave the item's place in "newest change first".
   */
  keepUpdatedAt?: boolean;
}

/** The item fields history records; a move changes projectId and number, and records both projects' names as projectName. */
const RECORDED = [
  "kind",
  "title",
  "description",
  "status",
  "parentId",
  "produced",
  "projectId",
  "projectName",
  "number",
  "assignee",
  "releasedFrom",
  "archivedAt",
] as const;

function diff(before: Task, after: Task): Changes {
  const changes: Record<string, { old: unknown; new: unknown }> = {};
  for (const field of RECORDED) {
    const moved = before.projectId !== after.projectId && (field === "projectName" || field === "number");
    // A note's links are a set: the same links in another order are no change.
    const comparable = (task: Task) => (field === "produced" ? [...task.produced].sort((a, b) => a - b) : task[field]);
    if (moved || JSON.stringify(comparable(before)) !== JSON.stringify(comparable(after))) {
      changes[field] = { old: before[field], new: after[field] };
    }
  }
  return changesSchema.parse(changes);
}

/**
 * Writes `after` over `before` with an event holding the changed fields' old and new values.
 * Writes nothing when no field differs. `archivedAt` is written as given: only `restore` clears it.
 */
function commit(db: DatabaseSync, before: Task, after: Task, change: Change): void {
  const changes = diff(before, after);
  if (Object.keys(changes).length === 0) return;
  if (changes.projectId || changes.number) place(db, before, after.projectId, after.number);
  if (changes.produced) link(db, before.id, after.produced, change.at);
  db.prepare(
    `UPDATE items SET kind = ?, parent_id = ?, title = ?, description = ?, status = ?, assignee_agent_id = ?,
       assignee_title = ?, released_from = ?, archived_at = ?, updated_at = ? WHERE id = ?`,
  ).run(
    after.kind,
    after.parentId,
    after.title,
    after.description,
    after.status,
    after.assignee?.agentId ?? null,
    after.assignee?.title ?? null,
    after.releasedFrom,
    after.archivedAt,
    change.keepUpdatedAt ? before.updatedAt : change.at,
    before.id,
  );
  record(db, before.id, change, changes);
}

/**
 * Puts the item at a project and number in its series. The place it leaves becomes a former place, so
 * its key keeps finding the item. The number is newly given out, so it is never one of its former places.
 */
function place(db: DatabaseSync, task: Task, projectId: TaskProjectId, number: number): void {
  const series = seriesOf(task.kind);
  db.prepare(
    `INSERT INTO item_former_places (item_id, position, board_id, series, number)
     VALUES (?, (SELECT coalesce(max(position) + 1, 0) FROM item_former_places WHERE item_id = ?), ?, ?, ?)`,
  ).run(task.id, task.id, task.projectId, series, task.number);
  db.prepare("UPDATE items SET board_id = ?, number = ? WHERE id = ?").run(projectId, number, task.id);
}

/** Makes a note's links exactly `produced`; links it keeps keep their time. */
function link(db: DatabaseSync, noteId: number, produced: readonly number[], at: string): void {
  const keep = JSON.stringify(produced);
  db.prepare("DELETE FROM item_links WHERE note_id = ? AND item_id NOT IN (SELECT value FROM json_each(?))").run(noteId, keep);
  const insert = db.prepare("INSERT OR IGNORE INTO item_links (note_id, item_id, created_at) VALUES (?, ?, ?)");
  for (const itemId of produced) insert.run(noteId, itemId, at);
}

/** An actor as stored: `user`, `system` or the agent id, and the agent's title. */
function actorColumns(actor: Actor): [string, string | null] {
  return actor.kind === "agent" ? [actor.agentId, actor.title] : [actor.kind, null];
}

function record(db: DatabaseSync, itemId: number, change: Change, changes: Changes): void {
  db.prepare("INSERT INTO events (item_id, at, actor, actor_title, type, changes) VALUES (?, ?, ?, ?, ?, ?)").run(
    itemId,
    change.at,
    ...actorColumns(change.actor),
    change.type,
    JSON.stringify(changes),
  );
}
