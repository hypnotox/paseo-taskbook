---
type: Project Topic
title: Task store
description: How the daemon keeps the board in SQLite (tables, keys, history and undo, archive, attachments, drafts, backups) and the rules the code keeps that SQLite does not; read before changing server/ storage code, shared/tasks.ts contracts, or the schema.
paths:
  - 'index.server.ts'
  - 'client/drafts.ts'
  - 'client/settings-screen.tsx'
  - 'server/store.ts'
  - 'server/schema.ts'
  - 'server/archive.ts'
  - 'server/attachments.ts'
  - 'server/backups.ts'
  - 'server/drafts.ts'
  - 'shared/tasks.ts'
  - 'shared/attachments.ts'
  - 'shared/settings.ts'
---

# Task store

`TaskStore` (`server/store.ts`) owns the board: one SQLite database that only the plugin process writes, through `node:sqlite` from the daemon's runtime. `index.server.ts` puts it at `$XDG_DATA_HOME/paseo-taskbook/taskbook.db` (default `~/.local/share/paseo-taskbook/`) with `backups/` and `attachments/` beside it.

## Reads, writes and pushes

- Every read goes to the database, inside one transaction, so a concurrent `sqlite3` edit is seen whole and agents' tools see hand edits at once.
- Every change runs in one synchronous `BEGIN IMMEDIATE` transaction, so changes never interleave, also across connections. Project names are resolved from Paseo before the transaction starts, so a write never waits on Paseo. The busy timeout is 1 second: `node:sqlite` waits synchronously and blocks the plugin's thread meanwhile.
- After a change that wrote anything, listeners get the snapshot the apps receive (`watchTasks`): every item on the board and every board. Archived items stay out, so the push does not grow with them; only the archived epics of tasks on the board go along as `archivedEpics` (id, key, title). Each epic's `progress` is counted over all its tasks, archived ones too, because clients lack them.
- A new database is built under a temporary name with the global board `T`, then renamed into place, so a failed creation leaves nothing behind.

## Schema

`server/schema.ts` holds the migrations; `PRAGMA user_version` is the number applied, and an older plugin refuses a database whose version is newer than it knows (so migrations are only ever appended, as AGENTS.md requires). `tests/schema.test.ts` checks that a database at every older version migrates to the same schema as a new one.

| Table | Holds |
|---|---|
| `boards` | One row per project id plus `global`: key, `next_task` (shared by tasks and epics), `next_note` |
| `board_former_keys` | Keys a board had before renames, in order |
| `items` | Tasks, epics and notes (`kind`): board, series (`task` or `note`), number, `parent_id`, title, description, status, the project name at the last save, assignee, `released_from`, timestamps, `archived_at` |
| `item_links` | The tasks and epics a note produced; deleted with either item |
| `item_former_places` | Board, series and number before each move |
| `events` | Every change: time, actor (`user`, `system` or an agent id), type, the changed fields' old and new values as JSON, and for an undo the event it reverts |
| `attachments` | Files on items: name, type, size, sha256, an optional preview data URL, who added it and when |
| `drafts` | The editor's unsaved fields per item, or per board and series for a new item |

Keys are not stored: an item's key is its board's current key plus its number, with `n` before a note's (`formatKey`, `parseKey`, `resolveKey` in `shared/tasks.ts`). Its project id is its `board_id` except `global`. A key resolves through current and former board keys, then current and former places.

## Rules SQLite does not check

The code (`validate` and friends in `server/store.ts`) keeps these, and a hand edit must too:

- A board key is used by no other board, as a current or a former key.
- `status` belongs to the item's kind: `backlog`, `todo`, `in_progress`, `review`, `done`, `cancelled` for tasks and epics, `open`, `processed`, `discarded` for notes. Another value makes every read fail with the parse error.
- A note's series is `note`, a task's or epic's `task`; `kind` changes only between `task` and `epic`, and an epic with tasks stays an epic.
- `parent_id` is set only on a task and names an epic on the same board.
- `item_links` go from a note to tasks and epics.
- `next_task` and `next_note` only grow, so numbers are never reused.
- `archived_at` is set only on an item in a final status. Clearing it by hand puts the item back until the next hourly check; set a status instead.
- An attachment's file is at `attachments/<item id>/<attachment id>-<safe name>`. The rule in `server/attachments.ts` must not change, or files stored under the old one are lost.

## History and undo

`commit` writes the new values and one event with the old and new values of every recorded field that changed, and writes nothing for a change that changes nothing. Undo (`undo`) applies the old values of the latest undoable event as a new `undone` event; `eventId` must name that event, so a stale view cannot undo something else.

- Undoable: `updated`, `assigned`, `claimed`, `inherited`, `archived`. Not undoable: `created`, `released` (it would hand the item back to a session that no longer runs), `attached` and `detached` (a removed file is gone), and events that changed only the dropped `tags` field. Undo skips past them to the change before.
- Undoing a move puts the item back at its old place, which stops being a former place; the place it leaves becomes one.
- An epic deleted or moved since cannot take a task back, and links to deleted items do not come back. Undoing an epic's move removes it from the tasks that joined it on the other board.
- Archiving, a session's release and a handoff leave `updatedAt` alone, so they do not reorder "newest change first". Attaching leaves it alone too, so a restored draft does not read as overtaken.

## Archive

`server/archive.ts` decides which items are due: on the board, in a final status, for at least the set days since the latest event that set the current status or brought the item back from the archive, falling back to `updatedAt` for an item created in a final status. `archive(now, days)` takes the clock as an argument. Any change that leaves a final status clears `archived_at` in the same event, so undoing that change archives the item again; `/ptask`'s claim brings a note back explicitly, since it keeps the note's status.

The setting is the SDK's plugin settings (`shared/settings.ts`, id `taskbook`, scope `host`): the daemon reads it with `server.registerSettings` and re-checks when `subscribe` reports a change; the apps edit it in a screen added with `addSettingsScreen` and `useSettings`. Invalid settings fall back to 14 days with an error line in the plugin's log. The timer and the RPCs live in `index.server.ts`.

## Attachments

Uploads from the apps go through `Uploads` (`server/attachments.ts`): begin opens a file in `attachments/.staging/`, chunks append in order while a sha256 runs, and finish hands the complete file to `TaskStore.attach`, which inserts the row, records an `attached` event and renames the file into the item's folder in one transaction. `task_attach` copies a local file into staging the same way. Uploads live in memory: a reload drops those in flight, and the staging folder is emptied at start. A removed attachment's file, and a deleted item's folder, are deleted after the change commits; a failure there is reported, not thrown.

Images are read back in chunks of `DOWNLOAD_CHUNK_BYTES`, a multiple of 3 so the chunks' base64 strings join into one data URL. Previews are the one stored at upload, else the file itself when it is a PNG, JPEG, WebP or GIF of at most one upload chunk.

## Drafts

Drafts (`server/drafts.ts`) are kept by the daemon because plugin client code has no storage that survives on the phone: `localStorage` exists only on web and desktop, and the SDK's only client-side state, `tab.state`, belongs to workspace panels. Draft writes go around the change notification and write no history, so typing does not resend the board to every app. The client's timing and restore rules are in `client/drafts.ts`.

## Backups

`backupDaily` copies the database with `VACUUM INTO` to `backups/taskbook-<local date>.db` once per day, at open and at the first hourly check after midnight, and keeps the newest 7. The copy is made after the open has migrated the database, so it never holds the schema from before an upgrade.

## Running the store under the daemon's runtime

The test suite uses the development Node's `node:sqlite`. To check behavior against the SQLite build Paseo ships, run a script with Paseo's own executable as Node (`ELECTRON_RUN_AS_NODE=1 <Paseo executable> --import ./hooks.mjs script.mjs`), where `hooks.mjs` registers a `module.registerHooks` resolve hook that retries a failed relative `./x.js` import as `./x.ts`, because the plugin's imports name `.js` files.
