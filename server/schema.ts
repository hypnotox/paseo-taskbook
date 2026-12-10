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
 * Schema migrations in order; the database's `PRAGMA user_version` counts how many have run.
 * Append new ones, never edit or reorder applied ones.
 */
const MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => db.exec(SCHEMA_V1),
  (db) => db.exec(SCHEMA_V2),
  (db) => db.exec(SCHEMA_V3),
  (db) => db.exec(SCHEMA_V4),
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Runs the migrations the database lacks, each in its own transaction. */
export function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get();
  const current = Number(row?.user_version ?? 0);
  if (current > MIGRATIONS.length) {
    throw new Error(`The task database has schema version ${current}, newer than this plugin's ${MIGRATIONS.length}.`);
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      MIGRATIONS[version](db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  }
}
