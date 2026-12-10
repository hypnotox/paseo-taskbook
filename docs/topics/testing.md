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

Every test that opens a database gets its own temporary directory from `tempStores()` in `tests/helpers.ts`, which hands out `TaskStore`s and plain `DatabaseSync` connections on that directory and removes it after the test. Do not construct `TaskStore` with any other paths.

`tests/server.test.ts` loads the real `index.server.ts`, which takes its data directory from `XDG_DATA_HOME` when the module loads. The file stubs that variable to a temporary directory before the dynamic import; keep any new test of `index.server.ts` in that file, or repeat the stub before importing it.

## Stand-ins for Paseo

- `fakePaseo()` answers `projects.list` with three projects (`alpha`, `beta`, `gamma`, rooted at `/work/<name>`), has no workspaces, and knows the sessions passed to it. Boards therefore get the keys `ALP`, `BET` and `GAM`. `server/projects.ts` caches the project list for 15 seconds per process, so every test file must use the same project set.
- `toolContext()` builds an agent tool call's context; `tests/agent-tools.test.ts` parses each input with the tool's own schema before calling `execute`, as Paseo does.
- `tests/server.test.ts` passes `contribute()` a stand-in server that records RPC handlers and hooks and serves settings the test controls.
- Time-dependent archive checks pass the clock to `TaskStore.archive`. Where the server archives with the real clock, the test moves an item's events into the past with a hand edit.

## What the suite covers

Store behavior (numbering, keys, moves, renames, claims and handoffs, history and undo, epics, notes and links, drafts, archive and the archive page, backups, attachments and uploads), the schema migrations from each older version, the permission rules, the composer's attachment search and ticket text, the client's draft logic (`client/drafts.ts`), the agent tools, and the server's RPC handlers, settings and session hooks.

## Still checked by hand

These need a running Paseo and its apps, so they are checked by hand before a release that touches them:

- All UI: the board, the item view and editor, History and Undo, the image viewer, the Archived view, the settings screen, the session pill's dialog, the Command Center's New note, and the phone layouts (web at 390×844 and the native Android app).
- The upload page (`client/upload-page.ts`) inside the app's frame: picking, dropping and pasting files, image shrinking, previews, and the frame's height and colours.
- `/ptask` from the composer, including as a session's first message and with `--take`; the client side of `/ptask` (`client/task-command.ts`) has no automated test.
- Attaching items through the composer's `+` menu, and how Paseo filters and orders the results the search returns.
- How agents in each harness (Claude, Codex, OpenCode, omp, Antigravity) follow the guidance: answering a bare key with `task_read`, running a task, ingesting a note, leaving a held item, and reading attachments without a prompt.
- A real `handoff_session`, the daily backup when the plugin runs past midnight, the hourly archive check in a running daemon, and drafts surviving a plugin reload or an app restart.
- Restoring a backup with `sqlite3 .restore` while the plugin has the database open.
