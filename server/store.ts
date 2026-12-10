import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  type Actor,
  type Assignee,
  type Attachment,
  type Board,
  type Boards,
  type Changes,
  type CreateInput,
  DEFAULT_GLOBAL_KEY,
  type Draft,
  type DraftScope,
  EVENT_TYPES,
  type EventType,
  type FormFields,
  GLOBAL_BOARD,
  type ItemRef,
  SYSTEM,
  type Series,
  type Task,
  type TaskEvent,
  UNDOABLE_EVENTS,
  type UpdatePatch,
  boardIdOf,
  byRecent,
  changesSchema,
  childrenOf,
  cleanKey,
  createInput,
  defaultStatus,
  formatKey,
  isFinal,
  itemStatusSchema,
  kindSchema,
  matchesText,
  parseKey,
  progressOf,
  refOf,
  resolveKey,
  seriesOf,
  statusesOf,
  suggestKey,
  updatePatch,
} from "../shared/tasks.js";
import { DOWNLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES } from "../shared/attachments.js";
import { archiveDue } from "./archive.js";
import { type StagedFile, attachmentPath, itemDir, stageCopy } from "./attachments.js";
import { backupDaily } from "./backups.js";
import { deleteDraft, readDraft, writeDraft } from "./drafts.js";
import { importLegacy, readLegacy } from "./legacy.js";
import { migrate } from "./schema.js";

/** Resolves a project id to its current name; null when unknown. */
export type NameOf = (projectId: string) => Promise<string | null>;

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

/** What the apps get: the items on the board, without archived ones, and every board. */
export interface Snapshot {
  tasks: Task[];
  boards: Boards;
  /** The archived epics of tasks on the board. */
  archivedEpics: ItemRef[];
}

export interface ArchivedQuery {
  query: string;
  /** A project id or `global`; null for every board. */
  boardId: string | null;
  offset: number;
  limit: number;
}

export interface ArchivedPage {
  items: Task[];
  total: number;
  /** Every project with archived items, by id, with the name its newest archived item remembered. */
  projects: { id: string; name: string | null }[];
}

export interface StoreFiles {
  /** The SQLite database. */
  database: string;
  /** The old JSON store, imported once when the database does not exist yet. */
  legacy: string;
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
 * The tasks, in a SQLite database that this plugin process alone writes. Every read goes to the
 * database. Each change runs in one synchronous transaction, so changes never interleave; project
 * names are resolved before it starts. Every change to a task writes a history event that Undo can
 * revert.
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
      this.report(new Error(`backup failed: ${message(err)}`));
      return null;
    }
  }

  async snapshot(): Promise<Snapshot> {
    return onBoard(this.read());
  }

  /** Every item, archived ones too, newest change first. */
  async list(): Promise<Task[]> {
    return [...this.read().tasks].sort(byRecent);
  }

  /**
   * A page of archived items matching the query, newest archived first, and how many match; plus
   * every project with archived items, whatever the query and board, by id.
   */
  async archived({ query, boardId, offset, limit }: ArchivedQuery): Promise<ArchivedPage> {
    const archived = this.read()
      .tasks.filter((item) => item.archivedAt !== null)
      .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "") || b.id - a.id);
    const matching = archived.filter(
      (item) => (boardId === null || boardIdOf(item.projectId) === boardId) && matchesText(item, query),
    );
    // The first item of a project is its newest archived one, whose name is the latest known.
    const projects = new Map<string, string | null>();
    for (const item of archived) {
      if (item.projectId !== null && !projects.has(item.projectId)) projects.set(item.projectId, item.projectName);
    }
    return {
      items: matching.slice(offset, offset + limit),
      total: matching.length,
      projects: [...projects].map(([id, name]) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  /**
   * The archived items related to an item: its epic, an epic's tasks, a note's produced items, the
   * notes it came from, and the epics and links its history names.
   */
  async related(id: number): Promise<Task[]> {
    const { tasks } = this.read();
    const item = tasks.find((candidate) => candidate.id === id);
    if (!item) throw new Error(`Item ${id} does not exist`);
    const ids = new Set<number | null>([item.parentId, ...item.produced]);
    for (const other of tasks) if (other.parentId === id || other.produced.includes(id)) ids.add(other.id);
    for (const { changes } of readEvents(this.connection(), id)) {
      for (const named of [changes.parentId?.old, changes.parentId?.new, ...(changes.produced?.old ?? []), ...(changes.produced?.new ?? [])]) {
        if (named !== undefined) ids.add(named);
      }
    }
    return tasks.filter((candidate) => candidate.archivedAt !== null && ids.has(candidate.id));
  }

  /**
   * Archives every item whose final status has not changed for `days` days, none for 0 (see
   * `archiveDue`), each with an `archived` event by the plugin. Leaves `updatedAt` alone. Returns
   * the items it archived.
   */
  async archive(now: Date, days: number): Promise<Task[]> {
    if (days <= 0) return [];
    return this.transaction((db) => {
      const at = now.toISOString();
      const due = readState(db).tasks.filter(
        (item) => item.archivedAt === null && isFinal(item) && archiveDue(item, readEvents(db, item.id), now, days),
      );
      return due.map((item) => {
        const after = { ...item, archivedAt: at };
        commit(db, item, after, { type: "archived", actor: SYSTEM, at, keepUpdatedAt: true });
        return after;
      });
    });
  }

  async boards(): Promise<Boards> {
    return this.read().boards;
  }

  async get(id: number): Promise<Task | null> {
    return this.read().tasks.find((task) => task.id === id) ?? null;
  }

  /** The item a key such as `HL-12` or `HL-n3` names now or named before a move or key rename. */
  async resolve(ref: string): Promise<Task | null> {
    const { tasks, boards } = this.read();
    return resolveKey(tasks, boards, ref);
  }

  /** The item's history, newest first. */
  async history(id: number): Promise<TaskEvent[]> {
    const db = this.connection();
    if (!db.prepare("SELECT 1 FROM items WHERE id = ?").get(id)) throw new Error(`Item ${id} does not exist`);
    return readEvents(db, id);
  }

  /** A new task, epic or note; the status defaults by kind. */
  async create(input: CreateInput, nameOf: NameOf, actor: Actor): Promise<Task> {
    const parsed = createInput.parse(input);
    const names = await resolveNames(nameOf, [parsed.projectId]);
    return this.transaction((db) => {
      const state = readState(db);
      const at = now();
      const projectName = parsed.projectId ? (names.get(parsed.projectId) ?? null) : null;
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
        projectId: parsed.projectId,
        projectName,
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
      const number = allocate(db, state.boards, parsed.projectId, projectName, series);
      const row = db
        .prepare(
          `INSERT INTO items (kind, board_id, series, number, parent_id, title, description, status, project_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          candidate.kind,
          boardIdOf(candidate.projectId),
          series,
          number,
          candidate.parentId,
          candidate.title,
          candidate.description,
          candidate.status,
          projectName,
          at,
          at,
        );
      const id = Number(row?.id);
      record(db, id, { type: "created", actor, at }, {});
      return taskById(db, id);
    });
  }

  /**
   * Changes the fields `patch` names. A move to another board gives a new number there and removes
   * the epic unless the patch names one on the target board; an epic that moves leaves its tasks
   * behind without an epic.
   */
  async update(id: number, patchInput: UpdatePatch, nameOf: NameOf, actor: Actor): Promise<Task> {
    const patch = updatePatch.parse(patchInput);
    const current = await this.get(id);
    const names = await resolveNames(nameOf, [patch.projectId === undefined ? current?.projectId : patch.projectId]);
    return this.transaction((db) => {
      const state = readState(db);
      const before = find(state, id);
      const at = now();
      const projectId = patch.projectId === undefined ? before.projectId : patch.projectId;
      const moved = projectId !== before.projectId;
      const kind = patch.kind ?? before.kind;
      // Refresh the remembered name whenever the item is saved, so renames carry over.
      const projectName = projectId
        ? (names.get(projectId) ?? (projectId === before.projectId ? before.projectName : null))
        : null;
      // Only a task has an epic, and only on its own board: a move or a kind change drops it.
      const keepsParent = kind === "task" && !moved;
      const after: Task = {
        ...before,
        kind,
        title: patch.title === undefined ? before.title : patch.title.trim(),
        description: patch.description ?? before.description,
        status: patch.status ?? before.status,
        parentId: patch.parentId !== undefined ? patch.parentId : keepsParent ? before.parentId : null,
        produced: patch.produced === undefined ? before.produced : [...new Set(patch.produced)],
        projectId,
        projectName,
      };
      validate(state, before, after);
      if (moved) {
        // A move: a new number on the target board; the old place keeps finding the item.
        after.number = allocate(db, state.boards, projectId, projectName, seriesOf(kind));
        if (before.kind === "epic") unparentChildren(db, state, before, actor, at);
      }
      commit(db, before, after, { type: "updated", actor, at });
      return taskById(db, id);
    });
  }

  /**
   * Deletes the item with its history and attachments; their files go once the delete has committed.
   * An epic's tasks stay, without an epic, which their history records.
   */
  async delete(id: number, actor: Actor): Promise<boolean> {
    const deleted = this.transaction((db) => {
      const state = readState(db);
      const item = state.tasks.find((candidate) => candidate.id === id);
      if (!item) return false;
      if (item.kind === "epic") unparentChildren(db, state, item, actor, now());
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
        if (!db.prepare("SELECT 1 FROM items WHERE id = ?").get(taskId)) throw new Error(`Item ${taskId} does not exist`);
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

  /** Removes an attachment with a `detached` event; its file goes once that has committed. Undo cannot bring it back. */
  async detach(taskId: number, attachmentId: number, actor: Actor): Promise<void> {
    const removed = this.transaction((db) => {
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
    const found = this.connection()
      .prepare("SELECT item_id, name, mime, size, thumbnail FROM attachments WHERE id = ?")
      .get(attachmentId);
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
    const found = this.connection()
      .prepare("SELECT item_id, name, mime, size, thumbnail FROM attachments WHERE id = ?")
      .get(attachmentId);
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
      this.report(new Error(`deleting ${path} failed: ${message(err)}`));
    }
  }

  /**
   * Assigns the item to `assignee`, or unassigns it with null. Throws `HeldError` when another
   * session holds it and `takeover` is false.
   */
  async assign(id: number, assignee: Assignee | null, takeover: boolean, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const before = find(readState(db), id);
      if (assignee && !takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      commit(db, before, { ...before, assignee, releasedFrom: null }, { type: "assigned", actor, at: now() });
      return taskById(db, id);
    });
  }

  /** `/ptask`: assigns the item named by `ref` and sets a task or epic in progress, in one write; a note keeps its status. */
  async claim(ref: string, assignee: Assignee, takeover: boolean, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const state = readState(db);
      const before = resolveKey(state.tasks, state.boards, ref);
      if (!before) throw new UnknownKeyError(ref);
      if (!takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      const status = before.kind === "note" ? before.status : "in_progress";
      // A note keeps its status, so an archived one is brought back explicitly; tasks and epics
      // come back by leaving their final status.
      const after = { ...before, assignee, releasedFrom: null, status, archivedAt: before.kind === "note" ? null : before.archivedAt };
      commit(db, before, after, { type: "claimed", actor, at: now() });
      return taskById(db, before.id);
    });
  }

  /** An archived session lets go of its items; a session continuing it can take them back. */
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

  /** Moves the items a session holds, or held when it was archived, to the session continuing it. */
  async inherit(fromAgentId: string, to: Assignee): Promise<number> {
    return this.transaction((db) => {
      const at = now();
      let count = 0;
      for (const task of readState(db).tasks) {
        const held = task.assignee?.agentId === fromAgentId || (task.assignee === null && task.releasedFrom === fromAgentId);
        if (!held) continue;
        commit(db, task, { ...task, assignee: to, releasedFrom: null }, { type: "inherited", actor: SYSTEM, at, keepUpdatedAt: true });
        count += 1;
      }
      return count;
    });
  }

  /** Renames a board's key; the old key stays reserved and keeps finding its items. */
  async setBoardKey(projectId: string | null, text: string): Promise<Board> {
    return this.transaction((db) => {
      const key = cleanKey(text);
      if (!key) throw new Error(`"${text}" is not a valid key: use 1 to 10 letters and digits, starting with a letter.`);
      const { boards } = readState(db);
      const boardId = boardIdOf(projectId);
      if (takenKeys(boards, boardId).has(key)) throw new Error(`The key ${key} is already used by another board.`);
      const board = boards[boardId];
      if (!board) {
        db.prepare("INSERT INTO boards (id, key) VALUES (?, ?)").run(boardId, key);
        return { key, formerKeys: [], next: 1, nextNote: 1 };
      }
      if (board.key === key) return board;
      db.prepare("DELETE FROM board_former_keys WHERE board_id = ? AND key = ?").run(boardId, key);
      db.prepare(
        `INSERT INTO board_former_keys (key, board_id, position)
         VALUES (?, ?, (SELECT coalesce(max(position) + 1, 0) FROM board_former_keys WHERE board_id = ?))`,
      ).run(board.key, boardId, boardId);
      db.prepare("UPDATE boards SET key = ? WHERE id = ?").run(key, boardId);
      return readState(db).boards[boardId];
    });
  }

  /**
   * Reverts the task's latest undoable change by applying its old values as a new, recorded
   * change. `eventId` must be that change, so a stale view cannot undo something else.
   */
  async undo(id: number, eventId: number, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const state = readState(db);
      const before = find(state, id);
      const target = readEvents(db, id).find((event) => event.undoable);
      if (!target) throw new Error(`${before.key} has no change to undo.`);
      if (target.id !== eventId) throw new Error(`${before.key} changed meanwhile; look at its history again.`);
      const { changes: c } = target;
      const exists = (itemId: number) => state.tasks.some((item) => item.id === itemId && item.kind !== "note");
      const after: Task = {
        ...before,
        kind: c.kind ? c.kind.old : before.kind,
        title: c.title ? c.title.old : before.title,
        description: c.description ? c.description.old : before.description,
        status: c.status ? c.status.old : before.status,
        parentId: c.parentId ? c.parentId.old : before.parentId,
        // Links to items deleted since cannot come back.
        produced: c.produced ? c.produced.old.filter(exists) : before.produced,
        projectId: c.projectId ? c.projectId.old : before.projectId,
        projectName: c.projectName ? c.projectName.old : before.projectName,
        number: c.number ? c.number.old : before.number,
        assignee: c.assignee ? c.assignee.old : before.assignee,
        releasedFrom: c.releasedFrom ? c.releasedFrom.old : before.releasedFrom,
        archivedAt: c.archivedAt ? c.archivedAt.old : before.archivedAt,
      };
      // An epic deleted or moved since cannot take the task back: it stays without one.
      if (after.parentId !== null && parentProblem(state, after) !== null) after.parentId = null;
      validate(state, before, after);
      const at = now();
      // Undoing an epic's move leaves the tasks that joined it on the other board without an epic.
      if (before.kind === "epic" && boardIdOf(before.projectId) !== boardIdOf(after.projectId)) {
        unparentChildren(db, state, before, actor, at);
      }
      commit(db, before, after, { type: "undone", actor, at, undoes: target.id });
      return taskById(db, id);
    });
  }

  /**
   * The editor's unsaved draft for a task or a board's new task. Drafts are not task changes: they
   * write no history and are not pushed, so typing does not resend the board to every app.
   */
  async draft(scope: DraftScope): Promise<Draft | null> {
    return readDraft(this.connection(), scope);
  }

  async saveDraft(scope: DraftScope, fields: FormFields, baseUpdatedAt: string | null): Promise<void> {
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

  /** The whole board, read in one transaction so a concurrent `sqlite3` edit is seen whole. */
  private read(): State {
    const db = this.connection();
    db.exec("BEGIN");
    try {
      return readState(db);
    } finally {
      db.exec("COMMIT");
    }
  }

  /** Runs `apply` as one write transaction; tells the listeners when it changed anything. */
  private transaction<T>(apply: (db: DatabaseSync) => T): T {
    const db = this.connection();
    const before = totalChanges(db);
    db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = apply(db);
      db.exec("COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
    if (totalChanges(db) !== before) {
      const snapshot = onBoard(this.read());
      for (const listener of this.listeners) listener(snapshot);
    }
    return result;
  }
}

export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const now = () => new Date().toISOString();

/** Project names resolved before a write, so its transaction never waits on Paseo. */
type Names = ReadonlyMap<string, string | null>;

async function resolveNames(nameOf: NameOf, ids: readonly (string | null | undefined)[]): Promise<Names> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  return new Map(await Promise.all(wanted.map(async (id) => [id, await nameOf(id)] as const)));
}

// --- Opening -------------------------------------------------------------------------------

function openDatabase(files: StoreFiles): DatabaseSync {
  mkdirSync(dirname(files.database), { recursive: true });
  if (!existsSync(files.database)) createDatabase(files);
  const db = new DatabaseSync(files.database, { timeout: BUSY_TIMEOUT_MS });
  try {
    configure(db);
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
 * Builds a new database under a temporary name, importing `tasks.json` when it exists, then moves
 * it into place and renames `tasks.json` to `tasks.json.migrated`. A failure leaves both as they
 * were, and the next open tries again.
 */
function createDatabase(files: StoreFiles): void {
  const temp = `${files.database}.new`;
  removeDatabase(temp);
  const legacy = existsSync(files.legacy) ? readLegacy(files.legacy) : null;
  const db = new DatabaseSync(temp);
  try {
    configure(db);
    migrate(db);
    if (legacy) importLegacy(db, legacy, now());
    else db.prepare("INSERT INTO boards (id, key) VALUES (?, ?)").run(GLOBAL_BOARD, DEFAULT_GLOBAL_KEY);
  } catch (err) {
    db.close();
    removeDatabase(temp);
    throw err;
  }
  // Closing checkpoints the WAL into the file, so renaming the file alone moves everything.
  db.close();
  renameSync(temp, files.database);
  if (legacy) renameSync(files.legacy, `${files.legacy}.migrated`);
}

function removeDatabase(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

// --- Reading -------------------------------------------------------------------------------

interface State {
  boards: Boards;
  /** By id. */
  tasks: Task[];
}

const boardRow = z.object({ id: z.string(), key: z.string(), next_task: z.number(), next_note: z.number() });
const formerKeyRow = z.object({ board_id: z.string(), key: z.string() });
const placeRow = z.object({ item_id: z.number(), board_id: z.string(), number: z.number() });
const linkRow = z.object({ note_id: z.number(), item_id: z.number() });
const itemRow = z.object({
  id: z.number(),
  kind: kindSchema,
  board_id: z.string(),
  number: z.number(),
  parent_id: z.number().nullable(),
  title: z.string(),
  description: z.string(),
  status: itemStatusSchema,
  project_name: z.string().nullable(),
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
  undoes: z.number().nullable(),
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

function readState(db: DatabaseSync): State {
  const boards: Boards = {};
  for (const row of rows(db, boardRow, "SELECT id, key, next_task, next_note FROM boards")) {
    boards[row.id] = { key: row.key, formerKeys: [], next: row.next_task, nextNote: row.next_note };
  }
  for (const row of rows(db, formerKeyRow, "SELECT board_id, key FROM board_former_keys ORDER BY board_id, position")) {
    boards[row.board_id]?.formerKeys.push(row.key);
  }
  const places = new Map<number, { boardId: string; number: number }[]>();
  const placeSql = "SELECT item_id, board_id, number FROM item_former_places ORDER BY item_id, position";
  for (const row of rows(db, placeRow, placeSql)) {
    const list = places.get(row.item_id) ?? [];
    list.push({ boardId: row.board_id, number: row.number });
    places.set(row.item_id, list);
  }
  const produced = new Map<number, number[]>();
  for (const row of rows(db, linkRow, "SELECT note_id, item_id FROM item_links ORDER BY note_id, created_at, item_id")) {
    const list = produced.get(row.note_id) ?? [];
    list.push(row.item_id);
    produced.set(row.note_id, list);
  }
  const attachments = readAttachments(db);
  const keyOf = (boardId: string, series: Series, number: number) => formatKey(boards[boardId]?.key ?? "?", series, number);
  const itemSql = `SELECT id, kind, board_id, number, parent_id, title, description, status, project_name, assignee_agent_id,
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
      formerKeys: formerPlaces.map((place) => keyOf(place.boardId, series, place.number)),
      title: row.title,
      description: row.description,
      status: row.status,
      projectId: row.board_id === GLOBAL_BOARD ? null : row.board_id,
      projectName: row.project_name,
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
  // Over all items, so an epic's archived tasks still count.
  return { boards, tasks: tasks.map((item) => (item.kind === "epic" ? { ...item, progress: progressOf(item, tasks) } : item)) };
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

/** The task's events, newest first, with the one Undo would revert marked. */
function readEvents(db: DatabaseSync, id: number): TaskEvent[] {
  const sql = "SELECT id, item_id, at, actor, actor_title, type, changes, undoes FROM events WHERE item_id = ? ORDER BY id DESC";
  const events = rows(db, eventRow, sql, id).map(
    (row): TaskEvent => ({
      id: row.id,
      taskId: row.item_id,
      at: row.at,
      actor: actorOf(row.actor, row.actor_title),
      type: row.type,
      changes: changesSchema.parse(JSON.parse(row.changes)),
      undoes: row.undoes,
      undoable: false,
    }),
  );
  // Undo walks back: the newest undoable change that no later event undid. An event that changed
  // nothing but tags, which are gone, has nothing left to revert.
  const undone = new Set(events.flatMap((event) => (event.undoes === null ? [] : [event.undoes])));
  const revertible = (event: TaskEvent) => Object.keys(event.changes).some((field) => field !== "tags");
  const next = events.find((event) => UNDOABLE_EVENTS.includes(event.type) && !undone.has(event.id) && revertible(event));
  if (next) next.undoable = true;
  return events;
}

function actorOf(actor: string, title: string | null): Actor {
  if (actor === "user" || actor === "system") return { kind: actor };
  return { kind: "agent", agentId: actor, title };
}

/**
 * The snapshot: archived items stay out, so the push does not grow with them. Only the archived
 * epics of tasks on the board go along, by key and title.
 */
function onBoard(state: State): Snapshot {
  const tasks = state.tasks.filter((item) => item.archivedAt === null).sort(byRecent);
  const parents = new Set(tasks.map((item) => item.parentId));
  const archivedEpics = state.tasks.filter((item) => item.archivedAt !== null && parents.has(item.id)).map(refOf);
  return { tasks, boards: state.boards, archivedEpics };
}

function find(state: State, id: number): Task {
  const task = state.tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error(`Item ${id} does not exist`);
  return task;
}

function taskById(db: DatabaseSync, id: number): Task {
  return find(readState(db), id);
}

/** Every key in use or reserved, upper-case. */
function takenKeys(boards: Boards, except?: string): Set<string> {
  const taken = new Set<string>();
  for (const [id, board] of Object.entries(boards)) {
    if (id === except) continue;
    taken.add(board.key);
    for (const key of board.formerKeys) taken.add(key);
  }
  return taken;
}

function totalChanges(db: DatabaseSync): number {
  return Number(db.prepare("SELECT total_changes() AS n").get()?.n);
}

// --- Writing -------------------------------------------------------------------------------

/**
 * The next number in a series of a project's board, creating the board with a suggested key on
 * first use. Updates `boards` to match.
 */
function allocate(db: DatabaseSync, boards: Boards, projectId: string | null, projectName: string | null, series: Series): number {
  const boardId = boardIdOf(projectId);
  let board = boards[boardId];
  if (!board) {
    const key = projectId ? suggestKey(projectName ?? "project", takenKeys(boards)) : DEFAULT_GLOBAL_KEY;
    db.prepare("INSERT INTO boards (id, key) VALUES (?, ?)").run(boardId, key);
    board = boards[boardId] = { key, formerKeys: [], next: 1, nextNote: 1 };
  }
  if (series === "note") {
    db.prepare("UPDATE boards SET next_note = next_note + 1 WHERE id = ?").run(boardId);
    return board.nextNote++;
  }
  db.prepare("UPDATE boards SET next_task = next_task + 1 WHERE id = ?").run(boardId);
  return board.next++;
}

const article = (kind: Task["kind"]) => (kind === "epic" ? "an epic" : `a ${kind}`);

/** Why `item`'s epic is not allowed; null when it has none or a valid one. */
function parentProblem(state: State, item: Task): string | null {
  if (item.parentId === null) return null;
  if (item.kind !== "task") return `Only tasks belong to an epic; ${item.key || "this item"} is ${article(item.kind)}.`;
  const parent = state.tasks.find((candidate) => candidate.id === item.parentId);
  if (!parent) return `Epic ${item.parentId} does not exist.`;
  if (parent.kind !== "epic") return `${parent.key} is ${article(parent.kind)}, not an epic; only epics hold tasks.`;
  // An epic turning into a task still reads as an epic in `state`.
  if (item.parentId === item.id) return `${item.key} cannot be its own epic.`;
  if (boardIdOf(parent.projectId) !== boardIdOf(item.projectId)) {
    return `${parent.key} is on another board; a task's epic must be on the task's own board.`;
  }
  return null;
}

/**
 * Throws when `after` breaks a rule SQLite does not check: statuses per kind, a note stays a note,
 * an epic only for tasks and on their board, an epic with tasks stays an epic, links only from a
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
  const parent = parentProblem(state, after);
  if (parent) throw new Error(parent);
  if (before?.kind === "epic" && after.kind !== "epic") {
    const children = childrenOf(before, state.tasks);
    if (children.length > 0) {
      throw new Error(`${before.key} is the epic of ${children.map((child) => child.key).join(", ")}; remove them from it first.`);
    }
  }
  if (after.produced.length > 0 && after.kind !== "note") throw new Error(`Only notes link to items they produced; ${name} is ${article(after.kind)}.`);
  for (const id of after.produced) {
    const target = state.tasks.find((candidate) => candidate.id === id);
    if (!target) throw new Error(`Item ${id} does not exist.`);
    if (target.kind === "note") throw new Error(`${target.key} is a note; a note links to the tasks and epics it produced.`);
  }
}

/** Removes the epic from each of its tasks, with an event on each task. */
function unparentChildren(db: DatabaseSync, state: State, epic: Task, actor: Actor, at: string): void {
  for (const child of childrenOf(epic, state.tasks)) {
    commit(db, child, { ...child, parentId: null }, { type: "updated", actor, at });
  }
}

interface Change {
  type: EventType;
  actor: Actor;
  at: string;
  /** For `undone`: the event it reverts. Recorded even when nothing differs, so Undo moves on. */
  undoes?: number;
  /**
   * A session's archive and handoff change only the assignment, and archiving an item only takes it
   * off the board; they leave the item's place in "newest change first".
   */
  keepUpdatedAt?: boolean;
}

/** The item fields history records; a move changes projectId and number, and records projectName. */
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
 * Writes nothing when no field differs, unless the change is an undo. An archived item whose status
 * is no longer final leaves the archive in the same change.
 */
function commit(db: DatabaseSync, before: Task, proposed: Task, change: Change): void {
  const after = isFinal(proposed) ? proposed : { ...proposed, archivedAt: null };
  const changes = diff(before, after);
  if (Object.keys(changes).length === 0 && change.undoes === undefined) return;
  if (changes.projectId || changes.number) place(db, before, boardIdOf(after.projectId), after.number);
  if (changes.produced) link(db, before.id, after.produced, change.at);
  db.prepare(
    `UPDATE items SET kind = ?, parent_id = ?, title = ?, description = ?, status = ?, project_name = ?, assignee_agent_id = ?,
       assignee_title = ?, released_from = ?, archived_at = ?, updated_at = ? WHERE id = ?`,
  ).run(
    after.kind,
    after.parentId,
    after.title,
    after.description,
    after.status,
    after.projectName,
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
 * Puts the item at a board and number in its series. The place it leaves becomes a former place, so
 * its key keeps finding the item; a former place it returns to, as an undone move does, stops being one.
 */
function place(db: DatabaseSync, task: Task, boardId: string, number: number): void {
  const series = seriesOf(task.kind);
  db.prepare("DELETE FROM item_former_places WHERE item_id = ? AND board_id = ? AND series = ? AND number = ?").run(
    task.id,
    boardId,
    series,
    number,
  );
  db.prepare(
    `INSERT INTO item_former_places (item_id, position, board_id, series, number)
     VALUES (?, (SELECT coalesce(max(position) + 1, 0) FROM item_former_places WHERE item_id = ?), ?, ?, ?)`,
  ).run(task.id, task.id, boardIdOf(task.projectId), series, task.number);
  db.prepare("UPDATE items SET board_id = ?, number = ? WHERE id = ?").run(boardId, number, task.id);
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
  db.prepare("INSERT INTO events (item_id, at, actor, actor_title, type, changes, undoes) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    itemId,
    change.at,
    ...actorColumns(change.actor),
    change.type,
    JSON.stringify(changes),
    change.undoes ?? null,
  );
}
