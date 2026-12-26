import type { DatabaseSync } from "node:sqlite";

/**
 * Version 1, laid out for the whole taskbook v2 epic so later tickets add tables or columns
 * through new migrations instead of rewriting these.
 *
 * - `boards`: one per project id, plus `global`. Each has a task counter and a note counter;
 *   numbers are never reused. A board key is unique among current keys here; that it is also
 *   unique against `board_former_keys` is checked in code.
 * - `items`: tasks now, epics and notes later (`kind`). Tasks and epics count in series `task`,
 *   notes in series `note`, so `HL-3` and a note `HL-n3` can coexist. `board_id` is the project
 *   id or `global`; the item's project id is derived from it. `tags` is a JSON array.
 * - `item_former_places`: where an item was before moves, in order; they still find it.
 * - `events`: every change to an item, with the old and new values of the fields it changed.
 *   `actor` is `user`, `system` or an agent id.
 */
const SCHEMA_V1 = `
CREATE TABLE boards (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  next_task INTEGER NOT NULL DEFAULT 1,
  next_note INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE board_former_keys (
  key TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  position INTEGER NOT NULL
) STRICT;

CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'epic', 'note')),
  board_id TEXT NOT NULL REFERENCES boards(id),
  series TEXT NOT NULL DEFAULT 'task' CHECK (series IN ('task', 'note')),
  number INTEGER NOT NULL CHECK (number > 0),
  parent_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  project_name TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  assignee_agent_id TEXT,
  assignee_title TEXT,
  released_from TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (board_id, series, number)
) STRICT;
CREATE INDEX items_parent ON items(parent_id);
CREATE INDEX items_assignee ON items(assignee_agent_id);

CREATE TABLE item_former_places (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  board_id TEXT NOT NULL REFERENCES boards(id),
  series TEXT NOT NULL DEFAULT 'task' CHECK (series IN ('task', 'note')),
  number INTEGER NOT NULL,
  PRIMARY KEY (item_id, position),
  UNIQUE (board_id, series, number)
) STRICT;

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_title TEXT,
  type TEXT NOT NULL,
  changes TEXT NOT NULL DEFAULT '{}',
  undoes INTEGER REFERENCES events(id)
) STRICT;
CREATE INDEX events_item ON events(item_id, id);
`;

/**
 * Version 2: `drafts`, the task editor's unsaved text, so a plugin reload or an app restart loses
 * nothing. One row per task (`item_id`, deleted with the task) or per board's new task
 * (`board_id`, a project id or `global`, which may have no board row yet). `fields` is the form
 * as JSON; `base_updated_at` is the task's `updated_at` the edits started from.
 */
const SCHEMA_V2 = `
CREATE TABLE drafts (
  item_id INTEGER UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  board_id TEXT UNIQUE,
  fields TEXT NOT NULL,
  base_updated_at TEXT,
  saved_at TEXT NOT NULL,
  CHECK ((item_id IS NULL) <> (board_id IS NULL))
) STRICT;
`;

/**
 * Version 3: epics and notes.
 *
 * - `items.tags` is dropped: tags are gone. Events from before keep the tag changes they recorded.
 * - `item_links`: which tasks and epics a note was processed into (`note_id` → `item_id`), deleted
 *   with either item. History records them as the note's `produced` list.
 * - `drafts` gets `series`, so a board has one new-item draft for a task or epic (`task`) and one
 *   for a note (`note`). SQLite cannot change a UNIQUE constraint in place, so the table is rebuilt;
 *   existing new-item drafts become `task` drafts.
 *
 * `items.kind`, `series` and `parent_id` and `boards.next_note` exist since version 1. That a
 * note's series is `note`, a parent is an epic on the same board, and a link goes from a note to a
 * task or epic is checked in code.
 */
const SCHEMA_V3 = `
ALTER TABLE items DROP COLUMN tags;

CREATE TABLE item_links (
  note_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (note_id, item_id)
) STRICT;
CREATE INDEX item_links_item ON item_links(item_id);

CREATE TABLE drafts_v3 (
  item_id INTEGER UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  board_id TEXT,
  series TEXT CHECK (series IN ('task', 'note')),
  fields TEXT NOT NULL,
  base_updated_at TEXT,
  saved_at TEXT NOT NULL,
  UNIQUE (board_id, series),
  CHECK ((item_id IS NULL) <> (board_id IS NULL)),
  CHECK ((board_id IS NULL) = (series IS NULL))
) STRICT;
INSERT INTO drafts_v3 (item_id, board_id, series, fields, base_updated_at, saved_at)
  SELECT item_id, board_id, CASE WHEN board_id IS NULL THEN NULL ELSE 'task' END, fields, base_updated_at, saved_at
  FROM drafts;
DROP TABLE drafts;
ALTER TABLE drafts_v3 RENAME TO drafts;
`;

/**
 * Version 4: `attachments`, files attached to items. The file itself is
 * `attachments/<item_id>/<id>-<safe name>` beside the database (see `server/attachments.ts`), so
 * the AUTOINCREMENT id is never reused and a file name never comes back. `thumbnail` is a small
 * `data:` URL preview the app made, or null. `added_by` is `user`, `system` or an agent id, as in
 * `events`. Rows go with their item; the files are deleted by the plugin after the delete commits.
 */
const SCHEMA_V4 = `
CREATE TABLE attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL,
  thumbnail TEXT,
  added_by TEXT NOT NULL,
  added_by_title TEXT,
  added_at TEXT NOT NULL
) STRICT;
CREATE INDEX attachments_item ON attachments(item_id, id);
`;

/**
 * Version 5: task projects. A board stops being a Paseo project and becomes the taskbook's own
 * project, which Paseo projects are linked to.
 *
 * - `boards` is the projects table from here on: `id` is an id the taskbook mints (`tp_…`), never a
 *   Paseo project id, and `name` is the project's own name. Names are unique without regard to
 *   case: the index covers ASCII, the code the rest.
 * - `board_links`: the Paseo projects linked to a project, at most one project each, with the name
 *   and root path Paseo last listed for them (null until its list is read).
 * - `items.project_name` is dropped: an item's project name is its project's.
 *
 * Existing rows:
 *
 * - Every board becomes a project with a new id. Its name is the newest stored name among its
 *   items (by creation), else its key. A name that is reserved or that several boards would share
 *   gets the key appended: `name (KEY)`.
 * - A board that belonged to a Paseo project gets one link to it, named as its items last stored
 *   that project's name, so the link can be recognized when Paseo no longer lists the project.
 * - The `global` board becomes the project "Global", without a link, when it has or ever had an
 *   item (items, former places, or a counter that moved; the plugin never wrote a former place
 *   without moving the counter, so that clause only keeps hand-edited data from failing the
 *   foreign keys). Otherwise it is removed.
 * - Drafts follow: a new-item draft moves to its board's new id, or is dropped with a board that
 *   is removed or never had a row. The project a draft's form names moves to the new id too; when
 *   it names none or no board, it becomes the draft's own project (an item draft: the item's).
 * - `events` keep the board ids and names they recorded; nothing resolves them any more.
 *
 * The ids are stored in `boards.id` and in every `board_id` column, so they change in place with
 * the foreign keys deferred to the commit. `PRAGMA foreign_keys = OFF` has no effect inside a
 * transaction; `defer_foreign_keys` does, and resets itself at the commit.
 */
function migrateToTaskProjects(db: DatabaseSync): void {
  db.exec(`
    PRAGMA defer_foreign_keys = ON;
    ALTER TABLE boards ADD COLUMN name TEXT NOT NULL DEFAULT '';
    CREATE TABLE board_links (
      paseo_project_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      name TEXT,
      root_path TEXT
    ) STRICT;
    CREATE INDEX board_links_board ON board_links(board_id);
  `);

  const GLOBAL = "global";
  const RESERVED = ["all", "own", "current"];
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const boards = db
    .prepare(
      `SELECT b.id, b.key,
         b.next_task > 1 OR b.next_note > 1
           OR EXISTS (SELECT 1 FROM items WHERE board_id = b.id)
           OR EXISTS (SELECT 1 FROM item_former_places WHERE board_id = b.id) AS used,
         (SELECT project_name FROM items WHERE board_id = b.id AND trim(coalesce(project_name, '')) <> ''
            ORDER BY created_at DESC, id DESC LIMIT 1) AS stored_name
       FROM boards b ORDER BY b.rowid`,
    )
    .all()
    .map((row) => ({
      oldId: String(row.id),
      key: String(row.key),
      used: Number(row.used) === 1,
      // The name Paseo had for the board's project at an item's last save: the link's last-known name.
      paseoName: text(row.stored_name)?.trim() ?? null,
      name: String(row.id) === GLOBAL ? "Global" : (text(row.stored_name)?.trim() ?? String(row.key)),
    }));

  const kept = boards.filter((board) => board.oldId !== GLOBAL || board.used);
  // Appending the key can itself meet a name another board has, so repeat until none clash.
  for (;;) {
    const count = new Map<string, number>();
    for (const board of kept) count.set(board.name.toLowerCase(), (count.get(board.name.toLowerCase()) ?? 0) + 1);
    const clashing = kept.filter((board) => RESERVED.includes(board.name.toLowerCase()) || (count.get(board.name.toLowerCase()) ?? 0) > 1);
    if (clashing.length === 0) break;
    for (const board of clashing) board.name = `${board.name} (${board.key})`;
  }

  if (!kept.some((board) => board.oldId === GLOBAL)) {
    db.exec("DELETE FROM board_former_keys WHERE board_id = 'global'; DELETE FROM boards WHERE id = 'global';");
  }

  const newIds = new Map<string, string>();
  const mint = db.prepare("SELECT 'tp_' || lower(hex(randomblob(6))) AS id");
  for (const board of kept) {
    const id = String(mint.get()?.id);
    newIds.set(board.oldId, id);
    db.prepare("UPDATE boards SET id = ?, name = ? WHERE id = ?").run(id, board.name, board.oldId);
    for (const table of ["board_former_keys", "items", "item_former_places"]) {
      db.prepare(`UPDATE ${table} SET board_id = ? WHERE board_id = ?`).run(id, board.oldId);
    }
    if (board.oldId !== GLOBAL) {
      db.prepare("INSERT INTO board_links (paseo_project_id, board_id, name) VALUES (?, ?, ?)").run(board.oldId, id, board.paseoName);
    }
  }

  const drafts = db
    .prepare(
      `SELECT d.rowid AS draft, d.board_id, i.board_id AS item_board, json_extract(d.fields, '$.projectId') AS form_project
       FROM drafts d LEFT JOIN items i ON i.id = d.item_id`,
    )
    .all();
  for (const draft of drafts) {
    // An item's board was renamed above, so `item_board` is a new id already.
    const own = text(draft.item_board) ?? newIds.get(text(draft.board_id) ?? "");
    if (own === undefined) {
      db.prepare("DELETE FROM drafts WHERE rowid = ?").run(draft.draft ?? null);
      continue;
    }
    const formProject = newIds.get(text(draft.form_project) ?? "") ?? own;
    db.prepare(
      "UPDATE drafts SET board_id = CASE WHEN item_id IS NULL THEN ? END, fields = json_set(fields, '$.projectId', ?) WHERE rowid = ?",
    ).run(own, formProject, draft.draft ?? null);
  }

  db.exec(`
    ALTER TABLE items DROP COLUMN project_name;
    CREATE UNIQUE INDEX boards_name ON boards(name COLLATE NOCASE);
  `);
}

/**
 * Version 6: a project can be archived. `archived_at` is when; null for a project on the board.
 * Its items keep their own `archived_at`, so restoring the project brings back what was there.
 */
const SCHEMA_V6 = "ALTER TABLE boards ADD COLUMN archived_at TEXT;";

/**
 * Version 7: `session_grants`, one row per session (agent id) whose grant from `/pboard` was ever
 * set. `granted` is 1 while the session's tools reach every project, 0 once the user took that back
 * or for a handoff successor that started without. `inherited_from` is the predecessor a successor
 * got its row from; null for a row the user set. Rows stay when their session is archived, so a
 * successor created afterwards still finds its predecessor's.
 */
const SCHEMA_V7 = `
CREATE TABLE session_grants (
  agent_id TEXT PRIMARY KEY,
  granted INTEGER NOT NULL CHECK (granted IN (0, 1)),
  inherited_from TEXT,
  set_at TEXT NOT NULL
) STRICT;
`;

/**
 * Version 8: `session_added_projects`, the projects a session's access adds to its own project
 * (`/pboard HL PE`), by id. `session_grants.granted` becomes the access's `all` flag, and a
 * `session_grants` row still means the access was set; a session can have added projects without
 * one. Rows are never deleted with their session.
 *
 * Until now holding an item made it reachable in any project. So that every session keeps reaching
 * what it holds, and a successor not settled yet still inherits it, each session that holds items
 * or was released from them gets those items' projects as added, without a `session_grants` row.
 * A session with `all` gets none: it covers every project already.
 */
const SCHEMA_V8 = `
CREATE TABLE session_added_projects (
  agent_id TEXT NOT NULL,
  board_id TEXT NOT NULL REFERENCES boards(id),
  PRIMARY KEY (agent_id, board_id)
) STRICT;

INSERT INTO session_added_projects (agent_id, board_id)
  SELECT agent_id, board_id FROM (
    SELECT assignee_agent_id AS agent_id, board_id FROM items WHERE assignee_agent_id IS NOT NULL
    UNION
    SELECT released_from AS agent_id, board_id FROM items WHERE released_from IS NOT NULL
  )
  WHERE agent_id NOT IN (SELECT agent_id FROM session_grants WHERE granted = 1);
`;

/**
 * Version 9: per-project default access for sessions whose own project is that project and whose
 * access was not overridden (`mode = 'default'`).
 *
 * - `boards.default_access_all`: 1 when the project's default access is every active project.
 * - `board_default_projects`: specific other projects included in a project's default access, in
 *   insertion order (`rowid`). `CHECK (board_id <> target_board_id)` keeps a project from listing
 *   itself.
 * - `session_grants` is rebuilt with a single 3-state `mode` (`'default'`, `'custom'`, `'all'`)
 *   instead of boolean `granted`, making conflicting states unrepresentable. Existing `granted = 1`
 *   rows become `'all'`, `granted = 0` rows with `session_added_projects` become `'custom'`, and
 *   un-widened `granted = 0` rows become `'default'` so those sessions follow project defaults.
 */
const SCHEMA_V9 = `
ALTER TABLE boards ADD COLUMN default_access_all INTEGER NOT NULL DEFAULT 0 CHECK (default_access_all IN (0, 1));

CREATE TABLE board_default_projects (
  board_id TEXT NOT NULL REFERENCES boards(id),
  target_board_id TEXT NOT NULL REFERENCES boards(id),
  PRIMARY KEY (board_id, target_board_id),
  CHECK (board_id <> target_board_id)
) STRICT;
CREATE INDEX board_default_projects_target ON board_default_projects(target_board_id);

CREATE TABLE session_grants_v9 (
  agent_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('default', 'custom', 'all')),
  inherited_from TEXT,
  set_at TEXT NOT NULL
) STRICT;
INSERT INTO session_grants_v9 (agent_id, mode, inherited_from, set_at)
  SELECT agent_id,
    CASE
      WHEN granted = 1 THEN 'all'
      WHEN EXISTS (SELECT 1 FROM session_added_projects WHERE agent_id = session_grants.agent_id) THEN 'custom'
      ELSE 'default'
    END,
    inherited_from,
    set_at
  FROM session_grants;
DROP TABLE session_grants;
ALTER TABLE session_grants_v9 RENAME TO session_grants;
`;

/** Classify once. A meta board stays meta as folders come and go. */
const SCHEMA_V10 = `
ALTER TABLE boards ADD COLUMN kind TEXT NOT NULL DEFAULT 'meta' CHECK (kind IN ('project', 'meta'));
UPDATE boards SET kind = 'project' WHERE id IN (SELECT board_id FROM board_links GROUP BY board_id HAVING COUNT(*) = 1);

CREATE TABLE board_links_v10 (
  paseo_project_id TEXT NOT NULL,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name TEXT,
  root_path TEXT,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  PRIMARY KEY (paseo_project_id, board_id)
) STRICT;
INSERT INTO board_links_v10
  SELECT l.paseo_project_id, l.board_id, l.name, l.root_path, b.kind = 'meta'
  FROM board_links l JOIN boards b ON b.id = l.board_id ORDER BY l.rowid;
DROP TABLE board_links;
ALTER TABLE board_links_v10 RENAME TO board_links;
CREATE INDEX board_links_board ON board_links(board_id);
CREATE UNIQUE INDEX board_links_default ON board_links(paseo_project_id) WHERE is_default = 1;

-- An explicitly restricted session could previously hold shared work as its own.
INSERT OR IGNORE INTO session_added_projects (agent_id, board_id)
  SELECT COALESCE(i.assignee_agent_id, i.released_from), i.board_id FROM items i
  JOIN board_links l ON l.board_id = i.board_id AND l.is_default = 1
  LEFT JOIN session_grants g ON g.agent_id = COALESCE(i.assignee_agent_id, i.released_from)
  WHERE g.mode = 'custom' OR (g.agent_id IS NULL AND EXISTS (
    SELECT 1 FROM session_added_projects a WHERE a.agent_id = COALESCE(i.assignee_agent_id, i.released_from)
  ));
`;

/**
 * Schema migrations in order; the database's `PRAGMA user_version` counts how many have run.
 * Append new ones, never edit or reorder applied ones.
 */
export const MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => db.exec(SCHEMA_V1),
  (db) => db.exec(SCHEMA_V2),
  (db) => db.exec(SCHEMA_V3),
  (db) => db.exec(SCHEMA_V4),
  migrateToTaskProjects,
  (db) => db.exec(SCHEMA_V6),
  (db) => db.exec(SCHEMA_V7),
  (db) => db.exec(SCHEMA_V8),
  (db) => db.exec(SCHEMA_V9),
  (db) => db.exec(SCHEMA_V10),
];

/** How many migrations the database has had: its `PRAGMA user_version`. */
export function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
}

/** Runs the migrations the database lacks, each in its own transaction. */
export function migrate(db: DatabaseSync): void {
  const current = schemaVersion(db);
  if (current > MIGRATIONS.length) {
    throw new Error(`The task database has schema version ${current}, newer than this plugin's ${MIGRATIONS.length}.`);
  }
  for (const [offset, step] of MIGRATIONS.slice(current).entries()) {
    const version = current + offset;
    db.exec("BEGIN IMMEDIATE");
    try {
      step(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  }
}
