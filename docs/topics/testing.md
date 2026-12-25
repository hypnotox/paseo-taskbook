---
type: Project Topic
title: Testing
description: How the vitest suite reaches the store, the server and the agent tools without the live data, and which checks still need a running Paseo.
paths:
  - 'tests/**'
  - 'vitest.config.ts'
---

# Testing

`npm test` runs the vitest suite in `tests/`; `npm run check` runs it after formatting, lint, types and dead-code checks, as CI does. Tests run on the development Node (22.18 or newer), whose `node:sqlite` is the same module the daemon's runtime provides, so the store needs no Paseo to run.

## Never the live data

Every test that opens a database gets its own temporary directory from `tempStores()` in `tests/helpers.ts`, which hands out `TaskStore`s and plain `DatabaseSync` connections on that directory and removes it after the test.

A new database has no projects and nothing creates one implicitly, so `open()` gives an empty store. `board()` gives a store with the projects most tests work in: `alpha`, `beta` and `gamma` (keys `ALP`, `BET`, `GAM`), each linked to the Paseo project of the same name that `fakePaseo()` lists, and `inbox` with the key `T` and no link. Project ids are minted at random, so tests take them from `board()` instead of writing them down.

`tests/server.test.ts` loads the real `index.server.ts`, which takes its data directory from `XDG_DATA_HOME` when the module loads. The file stubs that variable to a temporary directory before the dynamic import; keep any new test of `index.server.ts` in that file, or repeat the stub before importing it.

## Stand-ins for Paseo

- `fakePaseo()` answers `projects.list` with three Paseo projects (`prj_a`, `prj_b` and `prj_c`, named `alpha`, `beta` and `gamma` and rooted at `/work/<name>`), and knows the sessions and workspaces passed to it; a session given by its title alone works in `/work/alpha`, and the workspaces named as failing throw when looked up. A session's cwd under `/work/alpha` therefore puts it in the project `alpha` of `board()`. `server/projects.ts` caches the project list for 15 seconds per process, so every test file must use the same set.
- `toolContext()` builds an agent tool call's context, and `sessionTools()` calls the tools as one session (`a1` in `/work/alpha`, with a stand-in that knows the session `a2`, unless told otherwise), parsing each input with the tool's own schema before calling `execute`, as Paseo does. That session has its own project only: a test that works across projects for another reason than confinement sets `all` with `store.setAccess` first. Every call runs the backstop, so an item the session holds outside its access is released at its first call unless its workspace lookup fails.
- `tests/board-command.test.ts` runs `/pboard` against a stand-in for the context Paseo passes a slash command, which answers with the reply the test gives and records the request, the message to the agent, the text put back and the notice.
- `tests/server.test.ts` passes `contribute()` a stand-in server that records RPC handlers and hooks and serves settings the test controls.
- Time-dependent archive checks pass the clock to `TaskStore.archive`. Where the server archives with the real clock, the test moves an item's events into the past with a hand edit.
- Where a test needs one write inside a change to fail (the link of a project created for a folder), a trigger added to the temporary database by hand refuses it, so the store's own transaction is what rolls back.

## What the suite covers

Store behavior (projects, their links and default access, archiving and restoring a project—including cross-project release for widened default access—numbering, keys, moves, renames, claims and handoffs, history, epics, notes and links, drafts, the automatic archive, Archive by hand in each status of each kind, the read-only rule for archived items (`tests/item-archive.test.ts`: every refused change and take, the user's delete, what the plugin still does to them, epic progress), Restore and the archive page, backups, attachments and uploads), the schema migrations from each older version (including v8 → v9 mode migration), the permission rules, the composer's attachment search and ticket text, the client's draft logic (`client/drafts.ts`) and its decisions about projects (`client/projects.ts`) and about access (`tests/access.test.ts`, `client/access.ts`: `effectiveAccess`, 3-vs-4 chip Access row transitions, project default summaries, listed projects, assign blocks, release texts), how a session's project is resolved, the agent tools, confinement (`tests/confinement.test.ts`: every row of [the agents topic](agents.md#confinement), directed/non-transitive project defaults, archived default targets omitted from refusals, `/pboard own`/`default` overrides, cross-session handoff/move checks, backstop), session access (`tests/session-access.test.ts`: storage and reopen, setting `default`/`own`/`all`/selected, project default access CRUD/narrowing/widening/archiving/relinking, `/ptask` materialization and null-place safety, handoff ordering, `holderPlace`), `/pboard` (`tests/board-command.test.ts` and `tests/server.test.ts`: `own`, `default`, `all`, keys, previews, releases, notices, guidance, and `agent.create.after` handoffs), board open-item fate (`client/item-archive.ts`), release confirmation invalidation (`client/release-confirmation.ts`), offset-sliced archive loading (`client/archived.ts`), and server RPC handlers, settings and session hooks. The read-only rule is checked at each of its three entrances: the store, the apps' requests (`tests/server.test.ts`) and the agents' tools (`tests/agent-tools.test.ts`).

`tests/hierarchy.test.ts` exercises the optional Better Projects snapshot, key suggestions and reservations, creation candidates, nearest parents, duplicate checkouts, and combined board filtering with temporary stores.

## Still checked by hand

For Better Projects integration, use an isolated host with both plugins allowed. Create and link boards from each entry point, check matches from both ends, and move a nested project while viewing its parent’s tasks. Verify that selected default access stays fixed, and that Taskbook still works with Better Projects disabled.

These need a running Paseo and its apps, so they are checked by hand before a release that touches them:

- All UI: the board, the item view and editor, History, Archive in an item's view (also for an item a session holds, and from the session pill's dialog), an archived item's view (no Edit, a status badge that does not open, Restore, Delete), an item archived elsewhere while its editor is open, the image viewer, the Archived view, the Projects view with its forms, Default access section (Own project, All projects, Selected with expandable picker, archived target chips, narrowing release confirmation) and folder picker, Archive (including cross-project release list on widened defaults) and Restore on a project and the archived projects' cards, linking a folder from the session pill and from New workspace, the pill and the New workspace field in a folder linked to an archived project, the settings screen, the session pill's dialog with its Access row (3-chip vs 4-chip mode with Project default and its summary, Own project, All projects and Selected, adding and removing chips, an archived chip, the list of what a narrowing would release and its **Really …?**), the added projects' open items in it and New task in a folder without a project, the assign buttons turned off for an item outside the access with the project they name, the release confirmations when linking, relinking, unlinking, changing default access or creating a project for a folder in the Projects view, the pill and the New workspace field and when moving a held item in the editor, and the toast naming sessions that were not told, the pill's mark with added keys (including via project default), the Command Center's New note, and the phone layouts (web at 390×844 and the native Android app).
- The upload page (`client/upload-page.ts`) inside the app's frame: picking, dropping and pasting files, image shrinking, previews, and the frame's height and colours.
- `/ptask` from the composer, including as a session's first message, with `--take`, and for an archived item, which is refused with the command put back; the client side of `/ptask` (`client/task-command.ts`) has no automated test.
- `/pboard own`, `/pboard default`, `/pboard all` and `/pboard KEY…` from the composer: the pill's mark for `all` and for added keys, the usage toast with the command put back, the notice arriving behind a running turn, and the command as a session's first message, where the agent should ask for it again. Whether a `/pboard all` that another agent sends to a session as a prompt runs the command is not verified: the SDK offers slash commands to app code only, which suggests it arrives as text.
- The access across a daemon restart and across a real `handoff_session`, and that a session a widened session creates through Paseo does not have it.
- Attaching items through the composer's `+` menu, and how Paseo filters and orders the results the search returns.
- How agents in each harness (Claude, Codex, OpenCode, omp, Antigravity) follow the guidance: answering a bare key with `task_read`, running a task, ingesting a note, leaving a held item, and reading attachments without a prompt. For confinement: that a refused agent tells the user the `/ptask KEY` or `/pboard …` command its refusal names instead of working around the refusal, that it stops working on items the backstop released, that it treats the `/pboard` notice as a notice and stops working on the items it names as released, and that it reads the `/ptask` ticket's sentence about an added project as information. For an archived item: that an agent refused a change or a take tells the user that they can restore it, and neither retries nor recreates the item.
- The notices the daemon sends for the apps' releases arriving behind a running turn, and agents treating them as notices.
- A real `handoff_session`, the daily backup when the plugin runs past midnight, the hourly archive check in a running daemon, and drafts surviving a plugin reload or an app restart.
- Restoring a backup with `sqlite3 .restore` while the plugin has the database open.
