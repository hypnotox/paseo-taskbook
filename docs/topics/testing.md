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

- `fakePaseo()` answers `projects.list` with three Paseo projects (`prj_a`, `prj_b` and `prj_c`, named `alpha`, `beta` and `gamma` and rooted at `/work/<name>`), and knows the sessions and workspaces passed to it. A session's cwd under `/work/alpha` therefore puts it in the project `alpha` of `board()`. `server/projects.ts` caches the project list for 15 seconds per process, so every test file must use the same set.
- `toolContext()` builds an agent tool call's context; `tests/agent-tools.test.ts` parses each input with the tool's own schema before calling `execute`, as Paseo does.
- `tests/server.test.ts` passes `contribute()` a stand-in server that records RPC handlers and hooks and serves settings the test controls.
- Time-dependent archive checks pass the clock to `TaskStore.archive`. Where the server archives with the real clock, the test moves an item's events into the past with a hand edit.
- Where a test needs one write inside a change to fail (the link of a project created for a folder), a trigger added to the temporary database by hand refuses it, so the store's own transaction is what rolls back.

## What the suite covers

Store behavior (projects and their links, archiving and restoring a project, numbering, keys, moves, renames, claims and handoffs, history, epics, notes and links, drafts, archive, Restore and the archive page, backups, attachments and uploads), the schema migrations from each older version, the permission rules, the composer's attachment search and ticket text, the client's draft logic (`client/drafts.ts`) and its decisions about projects (`client/projects.ts`: a new item's project, the board's project filter, the folder picker's rows, dangling links, the projects list with its archived part, what a folder's pill and New workspace field offer and how they read, a new project's suggested key), how a session's project is resolved, the agent tools, and the server's RPC handlers, settings and session hooks.

## Still checked by hand

These need a running Paseo and its apps, so they are checked by hand before a release that touches them:

- All UI: the board, the item view and editor, History, Restore on an archived item, the image viewer, the Archived view, the Projects view with its forms and folder picker, Archive and Restore on a project and the archived projects' cards, linking a folder from the session pill and from New workspace, the pill and the New workspace field in a folder linked to an archived project, the settings screen, the session pill's dialog, the Command Center's New note, and the phone layouts (web at 390×844 and the native Android app).
- The upload page (`client/upload-page.ts`) inside the app's frame: picking, dropping and pasting files, image shrinking, previews, and the frame's height and colours.
- `/ptask` from the composer, including as a session's first message and with `--take`; the client side of `/ptask` (`client/task-command.ts`) has no automated test.
- Attaching items through the composer's `+` menu, and how Paseo filters and orders the results the search returns.
- How agents in each harness (Claude, Codex, OpenCode, omp, Antigravity) follow the guidance: answering a bare key with `task_read`, running a task, ingesting a note, leaving a held item, and reading attachments without a prompt.
- A real `handoff_session`, the daily backup when the plugin runs past midnight, the hourly archive check in a running daemon, and drafts surviving a plugin reload or an app restart.
- Restoring a backup with `sqlite3 .restore` while the plugin has the database open.
