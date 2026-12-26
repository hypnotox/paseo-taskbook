---
type: Project Topic
title: Task store
description: How the daemon keeps projects and their items in SQLite (tables, keys, links to Paseo projects, history, archive, attachments, drafts, backups) and the rules the code keeps that SQLite does not; read before changing server/ storage code, the contracts in shared/tasks.ts and shared/projects.ts, or the schema.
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
  - 'shared/projects.ts'
  - 'shared/attachments.ts'
  - 'shared/settings.ts'
---

# Task store

`TaskStore` (`server/store.ts`) owns the board: one SQLite database that only the plugin process writes, through `node:sqlite` from the daemon's runtime. `index.server.ts` puts it at `$XDG_DATA_HOME/paseo-taskbook/taskbook.db` (default `~/.local/share/paseo-taskbook/`) with `backups/` and `attachments/` beside it.

## Reads, writes and pushes

- Every read goes to the database, inside one transaction, so a concurrent `sqlite3` edit is seen whole and agents' tools see hand edits at once.
- Every change runs in one synchronous `BEGIN IMMEDIATE` transaction, so changes never interleave, also across connections. No write asks Paseo for anything, so none waits on it. The busy timeout is 1 second: `node:sqlite` waits synchronously and blocks the plugin's thread meanwhile.
- After a change that wrote anything, listeners get the snapshot the apps receive (`watchTasks`): every project with its links and `defaultAccess`, archived projects too, every item on the board, and, by agent id, the explicit access override of every session not in `"default"` mode (`sessionAccess`, including explicit own-only overrides). Archived items stay out, so the push does not grow with them; only the archived epics of tasks on the board go along as `archivedEpics` (id, key, title). The items of archived projects stay out as well, and `archivedProjects` counts them per project. Each epic's `progress` is counted by the daemon over its tasks, archived ones too, because clients lack them (`progressOf`: done tasks out of all but the cancelled ones and those archived in a status that is not final).
- A change that can release items for lost access can also run as a dry run: the same transaction rolled back, which returns what it would release and pushes nothing ([Session access](#session-access)).
- A board selection (`taskbook.bulk`) changes status or archives items by hand in one transaction. Each distinct item must be writable. A failure rolls back the selection, including its history. The reply counts changed items, skipping those already at the requested status.
- A new database is built under a temporary name, then renamed into place, so a failed creation leaves nothing behind. It has no projects.

## Projects and links

A project is the taskbook's own: a name, a key, an id the store mints (`tp_…`) and its items. It is not a Paseo project. Paseo projects, which are checkouts and folders, are linked to it: any number per project, and each Paseo project to one project at most. The two ids are distinct branded types in `shared/projects.ts` (`TaskProjectId`, `PaseoProjectId`), so the compiler refuses one where the other is expected.

- **Projects exist only once created.** `createProject` and `createProjectReleasing` are the only calls that make one. Creating an item in, moving an item to, setting a key for, linking to, or saving a new-item draft for an id that is no project fails.
- **A project created for a folder is linked in the same transaction.** `createProjectReleasing` takes an optional Paseo project id and links it as `linkProjectReleasing` does, moving a link the folder had, so a failure leaves neither the project nor the link. `createProject` makes a project without a folder and refuses one with a Paseo project id.
- **Every link change releases.** `linkProjectReleasing`, `unlinkProjectReleasing` and `createProjectReleasing` with a folder are the only calls that change links (besides `refreshLinks`, which only updates names and paths), so no link change skips the [release for lost access](#session-access). `update` is still there for the agents' tools, which refuse what a release would take, and for the apps' changes that cannot release anything (`updateItem` in `server/releases.ts`).
- **Names** are trimmed, not empty, unique without regard to case, and never `all`, `own` or `current`, which the agents' tools read as `project` arguments (`nameProblem`).
- **An item's `projectName` is its project's name when it is read.** It is not stored with the item, so a rename shows on every item at once and writes no event.
- **A link keeps the Paseo project's last-known name and root path,** so a link to a Paseo project that Paseo no longer lists can still be recognized. Whether a Paseo project keeps its id when it is removed and added again, or when its folder moves, is not known from the SDK; a link broken that way is replaced by hand. `refreshLinks` updates them from Paseo's list and writes only when one differs; `paseoProjects` in `server/projects.ts` calls it on every read of the list.
- **One rule maps a Paseo project to its project:** `projectOfPaseo` in `shared/projects.ts`, which the daemon and the apps both use. Its result names why there is none: the folder is in no Paseo project, its Paseo project has no link, or the linked project is archived.
- **A project can be archived, never deleted.** [Archived projects](#archived-projects) covers what that does.
- The apps manage projects through the `taskbook.project.*` RPCs. Projects have no history: events belong to items.

## Schema

`server/schema.ts` holds the migrations; `PRAGMA user_version` is the number applied, and an older plugin refuses a database whose version is newer than it knows (so migrations are only ever appended, as AGENTS.md requires). `tests/schema.test.ts` checks that a database at every older version migrates to the same schema as a new one.

| Table | Holds |
|---|---|
| `boards` | One row per project: id, name, key, `next_task` (shared by tasks and epics), `next_note`, `default_access_all` (1 for `all`, else 0), `archived_at` (null for a project that is not archived) |
| `board_former_keys` | Keys a project had before renames, in order |
| `board_links` | The Paseo projects linked to a project, one row per Paseo project: its last-known name and root path, null until Paseo's list is read |
| `board_default_projects` | Other projects included in a project's default access (`board_id` → `target_board_id`, `board_id <> target_board_id`), in insertion order |
| `items` | Tasks, epics and notes (`kind`): project (`board_id`), series (`task` or `note`), number, `parent_id`, title, description, status, assignee, `released_from`, timestamps, `archived_at` |
| `item_links` | The tasks and epics a note produced; deleted with either item |
| `item_former_places` | Project, series and number before each move |
| `events` | Every change: time, actor (`user`, `system` or an agent id), type, and the changed fields' old and new values as JSON. The `undoes` column is neither read nor written |
| `attachments` | Files on items: name, type, size, sha256, an optional preview data URL, who added it and when |
| `drafts` | The editor's unsaved fields per item, or per project and series for a new item |
| `session_grants` | One row per session (agent id) whose access was ever set, by the user or a handoff: `mode` (`'default'`, `'custom'`, or `'all'`), `inherited_from` (the predecessor a handoff successor got its row from, null for a row the user set), `set_at` |
| `session_added_projects` | The projects a session's explicit override adds to its own project: agent id and project (`board_id`). A session can have them without a `session_grants` row |

The tables and columns named `board` hold projects: `boards` is the projects table, and every `board_id` is a project's id.

Keys are not stored: an item's key is its project's current key plus its number, with `n` before a note's (`formatKey`, `parseKey`, `resolveKey` in `shared/tasks.ts`). A key resolves through current and former project keys, then current and former places.

Events written before schema version 5, when a board was a Paseo project or the `global` board, hold a Paseo project id or null as `projectId` and a name or null as `projectName`. Nothing resolves them, so `changesSchema` reads both as plain text.

## Rules SQLite does not check

The code (`validate` and friends in `server/store.ts`) keeps these, and a hand edit must too:

- A project's key is used by no other project, as a current or a former key. Archived projects count.
- A project's name is used by no other project in any case, archived ones too, and is not reserved. The index on `boards.name` refuses only names that differ in ASCII case.
- No item of an archived project has an assignee or a `released_from`, and none changes while `boards.archived_at` is set. Setting that column by hand skips the release, so use Archive in the apps.
- `status` belongs to the item's kind: `backlog`, `todo`, `in_progress`, `review`, `done`, `cancelled` for tasks and epics, `open`, `processed`, `discarded` for notes. Another value makes every read fail with the parse error.
- A note's series is `note`, a task's or epic's `task`; `kind` changes only between `task` and `epic`, and an epic with tasks stays an epic.
- `parent_id` is set only on a task and names an epic in the same project.
- `item_links` go from a note to tasks and epics.
- `next_task` and `next_note` only grow, so numbers are never reused.
- An item whose `archived_at` is set changes only through Restore or the user's delete, apart from what the plugin does itself ([Archive](#archive)). Its status can be any: `archived_at` is not tied to a final one. Clearing the column by hand puts the item back on the board, and an item in a final status is archived again at the next hourly check, so use Restore in the apps instead. Setting it by hand skips the release that Archive in the apps does.
- `session_grants` rows with `mode` `'default'` or `'all'` keep no rows in `session_added_projects`, and `boards` with `default_access_all = 1` keep no rows in `board_default_projects`.
- An attachment's file is at `attachments/<item id>/<attachment id>-<safe name>`. The rule in `server/attachments.ts` must not change, or files stored under the old one are lost.

## History

`commit` writes the new values and one event with the old and new values of every recorded field that changed, and writes nothing for a change that changes nothing.

- History is a read-only record: nothing in the plugin reverts a change, and the old values stay in the events.
- The event types are `EVENT_TYPES` in `shared/tasks.ts`. The plugin writes no `undone` event, but a database can hold them, so the type stays readable and is shown in the history.
- Archiving, Restore, a release and a handoff leave `updatedAt` alone, so they do not reorder "newest change first". Attaching leaves it alone too, so a restored draft does not read as overtaken.
- A `released` event that sets `releasedFrom` is a session's archive; one that does not is a project's archive, written as the user's change. `describeEvent` words them apart by that field.
- A `revoked` event is an item released because it fell outside its holder's access ([Session access](#session-access)). It leaves `releasedFrom` null, so no successor takes the item back. Its actor is whoever made the change: the user, or the system for the backstop.
- An `archived` event by `system` is the automatic archive; one by the user is Archive in the apps, which also holds the release when the item was held (`archived, unassigned`).
- `archivedAt` goes back to null only in a `restored` event. Databases from versions where a status change or `/ptask` took an item out of the archive hold that in `updated` and `claimed` events, which `archiveDue` and the history still read.

## Archive

An item is archived in two ways, and both leave its status and `updatedAt` alone:

- **Automatically.** `server/archive.ts` decides which items are due: on the board, in a final status, for at least the set days since the latest event that set the current status or brought the item back from the archive, falling back to `updatedAt` for an item created in a final status. `archive(now, days)` takes the clock as an argument and keeps the item's assignee.
- **By hand.** `archiveItem` archives an item in any status as the user's `archived` event, and in the same event clears `assignee` and `released_from`, so `inherit` finds nothing for a session that continues the holder. It fails for an item that is archived already. Agents have no tool for it.

**Only `restore` clears `archived_at`.** It keeps the status, writes a `restored` event by the user, and fails for an item that is not archived; a restored item in a final status is due again the set days after that event. `commit` writes `archivedAt` as it is given, so no other change takes an item out of the archive.

**An archived item is read-only until restored, and the store owns that** for the apps and for agents alike, beside the guard for archived projects:

- `writable` throws `ArchivedItemError`, which holds the one wording of the refusal, for every change a user or an agent asks for and for every take: `update` whatever the patch, `assign` and unassigning, `claim` (`/ptask`), `attach`, `detach`, and `delete` by an agent. A new change to items must pass it, through `changeable` when it names the item by id.
- **The user's Archive, Restore and delete** pass only the archived-project guard (`reachable`).
- **What the plugin does itself applies to archived items and leaves them archived:** `release` when a session is archived, `inherit` for the session that continues it, the release in `archiveProject`, the release for lost access, and an epic's deletion or move taking it from its tasks (`unparentChildren`). These call `commit` directly.
- Reads are unchanged: `get`, `resolve`, `list`, `archived` and `related` hand out archived items, and a change to another item can name one, as a note's produced item or a task's epic.

The setting is the SDK's plugin settings (`shared/settings.ts`, id `taskbook`, scope `host`): the daemon reads it with `server.registerSettings` and re-checks when `subscribe` reports a change; the apps edit it in a screen added with `addSettingsScreen` and `useSettings`. Invalid settings fall back to 14 days with an error line in the plugin's log. The timer and the RPCs live in `index.server.ts`.

### Archived projects

Archiving is a state of the project (`boards.archived_at`), not of its items: each item keeps its own `archived_at`, so `restoreProject` brings back what was on the board before. Projects have no history, so neither call writes an event of its own. While a project is archived:

- **Its items are out of reach, and the store owns that** for the apps and for agents alike. Every change to one (`update`, `assign`, `claim`, `attach`, `detach`, `delete`, `archiveItem`, `restore`), a new item in the project and a move into it throw `ArchivedProjectError`, which holds the one wording of the refusal. `resolve` throws it for a key of one of its items, judged by the project the item is in now, not by the key it was named with.
- **Every read that lists items leaves them out** (`inReach`): the snapshot, `list`, `archived` with its project ids, `related`, and `get`, which answers null. The project itself stays in `projects()` and in the snapshot.
- **Its held items were released for good.** `archiveProject` / `archiveProjectReleasing` clears `assignee` and `released_from` on each of its items, archived ones too, in the same transaction, as one `released` event per item, so `inherit` finds nothing for a session that continues another. When the project had widened `defaultAccess` and linked folders, `archiveProjectReleasing` also releases items in other projects held by `"default"` sessions in those folders as `revoked` events in the same transaction (`archiveProject` throws `NeedsHolderPlaces` if any exist).
- **Its links, default access, name and keys stay.** A folder linked to it can be linked to another project, which moves the link as any link moves; restoring returns the project with its default access and the links it still has.
- **The automatic archive skips its items.** Their days keep counting from their own events, so an item that came due meanwhile is archived at the first check after the restore.

## Session access

A session's stored access (`StoredSessionAccess` in `shared/projects.ts`) is either `"default"` (follow its own project's `defaultAccess` live) or an explicit `SessionAccess` override: `all` (every project that is not archived), or its own project plus a set of added projects (empty for strictly own-project-only). Each project's `defaultAccess` is a `SessionAccess` (directed, non-transitive; own-only by default). `effectiveAccess(stored, own, projects)` resolves `"default"` to `own.project.defaultAccess` with archived default targets omitted (or `OWN_ONLY` without an active own project), and leaves explicit overrides as-is. The own project is not stored: it is the project of the session's folder, resolved when it is needed. What the access does to the agents' tools is in [the agents topic](agents.md#confinement). The store keeps it and releases what falls outside it, and no store call checks it: the apps' requests are unconfined.

- **Storage.** A `session_grants` row means the access was set (`mode` is `'default'`, `'custom'`, or `'all'`). Explicit added projects live in `session_added_projects`, by id, so a rename or a new key keeps them. A session with no `session_grants` row and no `session_added_projects` is `"default"` (`set: false`); one with `session_added_projects` and no `session_grants` row (from the migration to schema 8 or an unsettled `/ptask`) counts as a custom override with `set: false`. Project defaults live on `boards.default_access_all` and `board_default_projects`. Rows are never deleted: access stays when a session or a project is archived.
- **Reading and setting.** `access` returns the stored access and whether it was set. `setAccess` sets it to `"default"` or an explicit `SessionAccess`, replacing any inherited access and added projects; `"default"`, `all`, and `OWN_ONLY` leave no `session_added_projects` rows. It refuses a project that does not exist, and an archived one the session's override does not have already; an added project stays while it is archived. Setting what is there already writes nothing.
- **Project default access.** `setProjectDefaultAccess` sets a project's `defaultAccess` (`all` or other project ids, refusing an archived source project, self, unknown targets, and newly added archived targets while keeping archived targets already present). When active coverage narrows and the project has linked folders, it checks `"default"` holders with items outside the new coverage, throws `NeedsHolderPlaces` if `release.places` lacks any candidate holder (avoiding TOCTOU races and skipping Paseo completely when widening or unlinked), and releases lost items only for `"default"` holders whose resolved own project is the edited project.
- **`/ptask` widens.** `claim` checks the claimant's `effectiveAccess` against the item's project in the same transaction; if already covered (including via project default or `all`), it adds nothing and leaves `"default"` intact. Otherwise `widenTo` materializes `[...effective.added, item.projectId]` into a custom override (switching an existing `'default'` row in `session_grants` to `'custom'`, and leaving archived default targets out). If `place` is null on a `"default"` session and any active linked project has widened `defaultAccess`, `claim` refuses with a retryable error rather than silently stripping an unknown project default. A refused claim adds nothing.
- **Handoff.** `inheritAccess` gives a successor without a `session_grants` row its predecessor's stored access: `'default'` stays `'default'` unless the successor already gained `session_added_projects` (in which case `'custom'`), `'all'` clears `session_added_projects`, and `'custom'` joins predecessor's added projects with the successor's, recording `inherited_from`. It is settled once, and runs before `inherit` in `agent.create.after` so an explicit override never picks up the successor's project default during `inherit`. `inherit` adds any handed-over item's project the successor's effective access lacks. A handoff never releases.
- **Release for lost access.** A held item, archived ones too, is outside its holder's access when Paseo no longer knows the holder, or when `effectiveAccess` does not cover the item's project (`accessCovers`). The releasing writes take a `Release` (`places`, `actor`, optional `dryRun`) and release lost items in the same transaction as `revoked` events through `commit`:
  - `setAccess` with a release, for the session itself;
  - `setProjectDefaultAccess` and `archiveProjectReleasing`, for `"default"` holders in that project when narrowing or archiving a widened project (using `NeedsHolderPlaces` when Paseo places are needed);
  - `linkProjectReleasing`, `unlinkProjectReleasing` and `createProjectReleasing`, for every holder (`holders` lists them), since any of them can be in the folder;
  - `updateReleasing`, the user's change of an item, for its holder; `taskbook.update` skips Paseo only when the item is unheld, does not move, or moves to a project the holder's explicit override covers without needing an own project;
  - `releaseOutsideAccess`, the backstop for a change on Paseo's side, for one session.
- **Places come from Paseo, before the transaction.** `holderPlace` and `holderPlaces` in `server/projects.ts` resolve them: `refresh()` null is `gone`; else the workspace's Paseo project, or for a session without a workspace, or one whose workspace Paseo names no project for, the Paseo project whose root holds its cwd. A Paseo call that fails throws, naming the session. The store maps a place to the own project through the links as the same transaction leaves them, so a link the change makes or removes counts. A concerned holder that holds items but has no place fails the write without changes.
- **The apps' previews** (`taskbook.release.preview`) run the same writes as dry runs, with the places resolved the same way, so a preview lists exactly what the change would release at that moment (`server/releases.ts`).
- A change to an access pushes the snapshot like any other change, and writes no event: events belong to items.

## Attachments

Uploads from the apps go through `Uploads` (`server/attachments.ts`): begin opens a file in `attachments/.staging/`, chunks append in order while a sha256 runs, and finish hands the complete file to `TaskStore.attach`, which inserts the row, records an `attached` event and renames the file into the item's folder in one transaction. `task_attach` copies a local file into staging the same way. Uploads live in memory: a reload drops those in flight, and the staging folder is emptied at start. A removed attachment's file, and a deleted item's folder, are deleted after the change commits; a failure there is reported, not thrown.

Images are read back in chunks of `DOWNLOAD_CHUNK_BYTES`, a multiple of 3 so the chunks' base64 strings join into one data URL. Previews are the one stored at upload, else the file itself when it is a PNG, JPEG, WebP or GIF of at most one upload chunk.

## Drafts

Drafts (`server/drafts.ts`) are kept by the daemon because plugin client code has no storage that survives on the phone: `localStorage` exists only on web and desktop, and the SDK's only client-side state, `tab.state`, belongs to workspace panels. Draft writes go around the change notification and write no history, so typing does not resend the board to every app. The client's timing and restore rules are in `client/drafts.ts`.

## Backups

`backupDaily` copies the database with `VACUUM INTO` to `backups/taskbook-<local date>.db` once per day, at open and at the first hourly check after midnight, and keeps the newest 7. The copy is written under a `.partial` name and renamed when complete, so an interrupted copy leaves no file that blocks the day's backup, and is made after the open has migrated the database, so it never holds the schema from before an upgrade.

Before an open runs any pending migration on an existing database, `backupBeforeUpgrade` copies it to `backups/taskbook-schema-<version>.db`, where the version is the schema the copy holds. The copy is written under another name and renamed when complete, and replaces a copy an earlier attempt at the same upgrade left. The daily rotation matches only dated names, so it neither counts nor deletes this copy; it stays until the user removes it.

## Running the store under the daemon's runtime

The test suite uses the development Node's `node:sqlite`. To check behavior against the SQLite build Paseo ships, run a script with Paseo's own executable as Node (`ELECTRON_RUN_AS_NODE=1 <Paseo executable> --import ./hooks.mjs script.mjs`), where `hooks.mjs` registers a `module.registerHooks` resolve hook that retries a failed relative `./x.js` import as `./x.ts`, because the plugin's imports name `.js` files.
