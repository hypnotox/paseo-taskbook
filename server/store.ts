import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { DOWNLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES } from "../shared/attachments.js";
import {
  nameProblem,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  paseoProjectIdSchema,
  type TaskProjectId,
  taskProjectIdSchema,
} from "../shared/projects.js";
import {
  type Actor,
  type ArchivedProjectCounts,
  type Assignee,
  type Attachment,
  byRecent,
  type Changes,
  type CreateInput,
  changesSchema,
  childrenOf,
  cleanKey,
  createInput,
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
 * What the apps get: every project with its links, archived ones too, the items on the board,
 * without archived items and without the items of archived projects, and the sessions with the grant.
 */
export interface Snapshot {
  tasks: Task[];
  projects: Project[];
  /** The archived epics of tasks on the board. */
  archivedEpics: ItemRef[];
  /** How many items each archived project holds, since the items themselves are left out. */
  archivedProjects: ArchivedProjectCounts[];
  /** The agent ids of the sessions whose tools reach every project (`/pboard all`), by id. */
  grantedSessions: string[];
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
      this.report(new Error(`backup failed: ${message(err)}`));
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
   * archived, gives a new number there and removes the epic unless the patch names one in the
   * target project; an epic that moves leaves its tasks behind without an epic. Throws
   * `ArchivedItemError` for an archived item, whatever the patch.
   */
  async update(id: number, patchInput: UpdatePatch, actor: Actor): Promise<Task> {
    const patch = updatePatch.parse(patchInput);
    return this.transaction((db) => {
      const state = readState(db);
      const before = changeable(state, id);
      const at = now();
      const project = activeProject(state.projects, patch.projectId ?? before.projectId);
      const moved = project.id !== before.projectId;
      const kind = patch.kind ?? before.kind;
      // Only a task has an epic, and only in its own project: a move or a kind change drops it.
      const keepsParent = kind === "task" && !moved;
      const after: Task = {
        ...before,
        kind,
        title: patch.title === undefined ? before.title : patch.title.trim(),
        description: patch.description ?? before.description,
        status: patch.status ?? before.status,
        parentId: patch.parentId !== undefined ? patch.parentId : keepsParent ? before.parentId : null,
        produced: patch.produced === undefined ? before.produced : [...new Set(patch.produced)],
        projectId: project.id,
        projectName: project.name,
      };
      validate(state, before, after);
      if (moved) {
        // A move: a new number in the target project; the old place keeps finding the item.
        after.number = allocate(db, project.id, seriesOf(kind));
        if (before.kind === "epic") unparentChildren(db, state, before, actor, at);
      }
      commit(db, before, after, { type: "updated", actor, at });
      return taskById(db, id);
    });
  }

  /**
   * Deletes the item with its history and attachments; their files go once the delete has committed.
   * An epic's tasks stay, without an epic, which their history records. The user can delete an
   * archived item; an agent cannot, as it cannot change one.
   */
  async delete(id: number, actor: Actor): Promise<boolean> {
    const deleted = this.transaction((db) => {
      const state = readState(db);
      const item = state.tasks.find((candidate) => candidate.id === id);
      if (!item) return false;
      if (actor.kind === "agent") writable(state, item, item.key);
      else reachable(state, item, item.key);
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
      this.report(new Error(`deleting ${path} failed: ${message(err)}`));
    }
  }

  /**
   * Assigns the item to `assignee`, or unassigns it with null. Throws `HeldError` when another
   * session holds it and `takeover` is false.
   */
  async assign(id: number, assignee: Assignee | null, takeover: boolean, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const before = changeable(readState(db), id);
      if (assignee && !takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      commit(db, before, { ...before, assignee, releasedFrom: null }, { type: "assigned", actor, at: now() });
      return taskById(db, id);
    });
  }

  /**
   * `/ptask`: assigns the item named by `ref` and sets a task or epic in progress, in one write; a
   * note keeps its status. Throws `ArchivedItemError` for an archived item, which no session can take.
   */
  async claim(ref: string, assignee: Assignee, takeover: boolean, actor: Actor): Promise<Task> {
    return this.transaction((db) => {
      const state = readState(db);
      const before = resolveKey(state.tasks, state.projects, ref);
      if (!before) throw new UnknownKeyError(ref);
      writable(state, before, ref.trim());
      if (!takeover && before.assignee && before.assignee.agentId !== assignee.agentId) throw new HeldError(before);
      const status = before.kind === "note" ? before.status : "in_progress";
      commit(db, before, { ...before, assignee, releasedFrom: null, status }, { type: "claimed", actor, at: now() });
      return taskById(db, before.id);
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
      if (before.archivedAt !== null) throw new Error(`${before.key} is archived already.`);
      const at = now();
      const after = { ...before, archivedAt: at, assignee: null, releasedFrom: null };
      commit(db, before, after, { type: "archived", actor, at, keepUpdatedAt: true });
      return taskById(db, id);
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

  /** Moves the items a session holds, or held when it was archived, to the session continuing it; archived ones too, which stay archived. */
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

  /**
   * `/pboard`: gives the session's tools every project (`all`), or takes that back (`own`). The
   * user's setting, so it replaces one the session inherited. It stays when the session is
   * archived, for a session that continues it.
   */
  async setGrant(agentId: string, granted: boolean): Promise<void> {
    this.transaction((db) => {
      db.prepare(
        `INSERT INTO session_grants (agent_id, granted, inherited_from, set_at) VALUES (?, ?, NULL, ?)
         ON CONFLICT (agent_id) DO UPDATE SET granted = excluded.granted, inherited_from = NULL, set_at = excluded.set_at
         WHERE granted <> excluded.granted OR inherited_from IS NOT NULL`,
      ).run(agentId, granted ? 1 : 0, now());
    });
  }

  /** Whether the session has the grant; null when it was never set for it, by the user or a handoff. */
  async grant(agentId: string): Promise<boolean | null> {
    return this.read((db) => readGrant(db, agentId));
  }

  /**
   * Gives a session that continues another its predecessor's grant as it is now, on or off, and
   * returns it. Settled once: a session whose grant was set already keeps it, so what the
   * predecessor gets or loses later does not reach it, and neither call order nor a repeat matters.
   */
  async inheritGrant(fromAgentId: string, toAgentId: string): Promise<boolean> {
    return this.transaction((db) => {
      const settled = readGrant(db, toAgentId);
      if (settled !== null) return settled;
      const granted = readGrant(db, fromAgentId) ?? false;
      db.prepare("INSERT INTO session_grants (agent_id, granted, inherited_from, set_at) VALUES (?, ?, ?, ?)").run(
        toAgentId,
        granted ? 1 : 0,
        fromAgentId,
        now(),
      );
      return granted;
    });
  }

  /**
   * A new project without items. The key is `key` when given, else one suggested from the name that
   * no project uses or used. With `paseoProjectId`, that Paseo project is linked to it in the same
   * change, as `linkProject` links it, so the project never exists without the link. Throws for a
   * name that is empty, reserved or taken, and for a key that is invalid or taken.
   */
  async createProject(input: NewProject): Promise<Project> {
    return this.transaction((db) => {
      const projects = readProjects(db);
      const name = validName(projects, input.name, null);
      const taken = takenKeys(projects, null);
      const key = input.key === undefined ? suggestKey(name, taken) : freeKey(input.key, taken);
      const id = newProjectId();
      db.prepare("INSERT INTO boards (id, name, key) VALUES (?, ?, ?)").run(id, name, key);
      if (input.paseoProjectId !== undefined) linkFolder(db, id, input.paseoProjectId);
      return projectById(readProjects(db), id);
    });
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
   * Archives a project: it and its items are out of reach until `restoreProject`. Archiving is a
   * state of the project alone, so each item keeps its own archive state and its place in "newest
   * change first", and the project keeps its links, name and keys. In the same change, every item
   * a session holds in it, or held when that session was archived, is released for good, by
   * `actor`, an archived item too: no session continuing another inherits it. Throws for a project
   * that is archived.
   */
  async archiveProject(id: TaskProjectId, actor: Actor): Promise<Project> {
    return this.transaction((db) => {
      const state = readState(db);
      const project = projectById(state.projects, id);
      if (project.archivedAt !== null) throw new Error(`${project.name} is archived already.`);
      const at = now();
      for (const task of state.tasks) {
        if (task.projectId !== id || (task.assignee === null && task.releasedFrom === null)) continue;
        commit(db, task, { ...task, assignee: null, releasedFrom: null }, { type: "released", actor, at, keepUpdatedAt: true });
      }
      db.prepare("UPDATE boards SET archived_at = ? WHERE id = ?").run(at, id);
      return projectById(readProjects(db), id);
    });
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

  /**
   * Links a Paseo project to the project. A Paseo project has one link at most, so a link it has
   * to another project moves here, keeping its last-known name and root path.
   */
  async linkProject(id: TaskProjectId, paseoProjectId: PaseoProjectId): Promise<Project> {
    return this.transaction((db) => {
      // A folder linked to an archived project would leave its sessions without one.
      activeProject(readProjects(db), id);
      linkFolder(db, id, paseoProjectId);
      return projectById(readProjects(db), id);
    });
  }

  /** Removes a Paseo project's link and returns the project it was linked to; throws when it has none. */
  async unlinkProject(paseoProjectId: PaseoProjectId): Promise<Project> {
    return this.transaction((db) => {
      const linked = readProjects(db).find((project) => project.links.some((link) => link.paseoProjectId === paseoProjectId));
      if (!linked) throw new Error("This folder is not linked to a project.");
      db.prepare("DELETE FROM board_links WHERE paseo_project_id = ?").run(paseoProjectId);
      return projectById(readProjects(db), linked.id);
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
      const snapshot = this.read(readSnapshot);
      for (const listener of this.listeners) listener(snapshot);
    }
    return result;
  }
}

export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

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
  id: taskProjectIdSchema,
  name: z.string(),
  key: z.string(),
  next_task: z.number(),
  next_note: z.number(),
  archived_at: z.string().nullable(),
});
const formerKeyRow = z.object({ board_id: z.string(), key: z.string() });
const boardLinkRow = z.object({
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
const grantRow = z.object({ agent_id: z.string(), granted: z.number() });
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

/** Every project with its former keys and links, by name, archived ones too. */
function readProjects(db: DatabaseSync): Project[] {
  const byId = new Map<string, Project>();
  for (const row of rows(db, boardRow, "SELECT id, name, key, next_task, next_note, archived_at FROM boards")) {
    byId.set(row.id, {
      id: row.id,
      name: row.name,
      key: row.key,
      formerKeys: [],
      next: row.next_task,
      nextNote: row.next_note,
      links: [],
      archivedAt: row.archived_at,
    });
  }
  for (const row of rows(db, formerKeyRow, "SELECT board_id, key FROM board_former_keys ORDER BY board_id, position")) {
    byId.get(row.board_id)?.formerKeys.push(row.key);
  }
  const linkSql = "SELECT paseo_project_id, board_id, name, root_path FROM board_links ORDER BY rowid";
  for (const row of rows(db, boardLinkRow, linkSql)) {
    byId.get(row.board_id)?.links.push({ paseoProjectId: row.paseo_project_id, name: row.name, rootPath: row.root_path });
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
  // Over all items: an epic's archived tasks count too, unless they were archived unfinished (`progressOf`).
  return { projects, tasks: tasks.map((item) => (item.kind === "epic" ? { ...item, progress: progressOf(item, tasks) } : item)) };
}

/** Whether the session has the grant; null when it has no row. */
function readGrant(db: DatabaseSync, agentId: string): boolean | null {
  const [row] = rows(db, grantRow, "SELECT agent_id, granted FROM session_grants WHERE agent_id = ?", agentId);
  return row ? row.granted === 1 : null;
}

/** What the apps are pushed: the board, and the sessions that have the grant. */
function readSnapshot(db: DatabaseSync): Snapshot {
  const granted = rows(db, grantRow, "SELECT agent_id, granted FROM session_grants WHERE granted = 1 ORDER BY agent_id");
  return { ...onBoard(readState(db)), grantedSessions: granted.map((row) => row.agent_id) };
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
function onBoard(state: State): Omit<Snapshot, "grantedSessions"> {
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

/** Links a Paseo project to an existing project; a link it has to another project moves, keeping what is known of the folder. */
function linkFolder(db: DatabaseSync, id: TaskProjectId, paseoProjectId: PaseoProjectId): void {
  db.prepare(
    `INSERT INTO board_links (paseo_project_id, board_id) VALUES (?, ?)
     ON CONFLICT (paseo_project_id) DO UPDATE SET board_id = excluded.board_id WHERE board_id <> excluded.board_id`,
  ).run(paseoProjectId, id);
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

/** Takes the next number in a series of an existing project. */
function allocate(db: DatabaseSync, projectId: TaskProjectId, series: Series): number {
  const counter = series === "note" ? "next_note" : "next_task";
  const row = db.prepare(`UPDATE boards SET ${counter} = ${counter} + 1 WHERE id = ? RETURNING ${counter} - 1 AS number`).get(projectId);
  if (!row) throw new Error(`Project ${projectId} disappeared while an item was numbered.`);
  return Number(row.number);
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
  if (parent.projectId !== item.projectId) {
    return `${parent.key} is in another project; a task's epic must be in the task's own project.`;
  }
  return null;
}

/**
 * Throws when `after` breaks a rule SQLite does not check: statuses per kind, a note stays a note,
 * an epic only for tasks and in their project, an epic with tasks stays an epic, links only from a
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
  if (after.produced.length > 0 && after.kind !== "note")
    throw new Error(`Only notes link to items they produced; ${name} is ${article(after.kind)}.`);
  for (const id of after.produced) {
    const target = state.tasks.find((candidate) => candidate.id === id);
    if (!target) throw new Error(`Item ${id} does not exist.`);
    if (target.kind === "note") throw new Error(`${target.key} is a note; a note links to the tasks and epics it produced.`);
  }
}

/** Removes the epic from each of its tasks, archived ones too, with an event on each task. */
function unparentChildren(db: DatabaseSync, state: State, epic: Task, actor: Actor, at: string): void {
  for (const child of childrenOf(epic, state.tasks)) {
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
