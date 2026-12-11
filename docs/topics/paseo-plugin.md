---
type: Project Topic
title: Paseo plugin and apps
description: How the plugin fits Paseo's SDK and apps (entry points, RPCs, the upload frame, the image viewer, composer attachments) and the SDK limits behind those designs; read before changing index.*, client/, or the RPC contracts in shared/.
paths:
  - 'index.server.ts'
  - 'index.client.tsx'
  - 'paseo-plugin.json'
  - 'client/**'
  - 'shared/**'
---

# Paseo plugin and apps

The repository root is the plugin, compiled by Paseo directly from `index.server.ts`, `index.client.tsx` and the modules under `server/`, `client/` and `shared/`. It requires Paseo 0.20.3 or newer (`paseo-plugin.json`).

## Boundaries

- Client code renders React Native in every app (web, desktop, Android) with React supplied by Paseo; `react` is a development dependency for type checks only.
- RPC and subscription contracts live in `shared/` (`shared/tasks.ts`, `shared/attachments.ts`, `shared/attach.ts`); RPC names must match `^[a-z][a-z0-9._-]*$`. Requests from the apps are recorded as the user's changes.
- The client holds the pushed board, which is every project with its links, every item on the board and the access of every session that reaches beyond its own project (`sessionAccess`, `client/store.ts`), and loads archived items on demand (`taskbook.archived`, `taskbook.related`, `taskbook.get`, `taskbook.resolve`).
- An archived item is read-only in the apps until **Restore**, and [the store](store.md#archive) refuses the changes whatever an app sends. `TaskPanel` (`client/task-view.tsx`) shows such an item in its view only, with **Restore** and **Delete**: no editor, no status picker on its badge or its row, no assign buttons, no upload area. An item archived while its editor is open goes back to the view, and the editor's text stays as a draft.
- **Archive** in an item's view (`taskbook.archive`) takes the item off the pushed board. The board screen notices that the open item left the board, asks the daemon what became of it, and keeps the panel open on the archived item; a restored item is taken from the board again (`openItemFate` in `client/item-archive.ts`). The session's dialog lists board items only, so there the panel closes.
- An archived project is in the pushed board, but its items are not, and no request hands one out: the client has only the counts the push carries (`archivedProjects`). Lists of projects to pick from use `activeProjects` in `shared/projects.ts`; a new project's name and key are still checked against every project.
- The apps name projects by task project id. Paseo hands the apps a Paseo project id (a workspace's, or the one chosen in New workspace), which `projectOfPaseo` in `shared/projects.ts` maps to the linked project.
- What a folder's composer pill and New workspace field lead to is `folderEntry` in `client/projects.ts`: the linked project's tasks; for a Paseo project without a link, **Link to project** and **New project** (`LinkFolder` in `client/project-forms.tsx`, shown in the same dialog); for a folder linked to an archived project, that project by name with **Restore** above the same two choices, which move the link; for a folder in no Paseo project nothing, unless the session holds an item or has `/pboard all`. No link is offered before the board has arrived, when every folder looks like one without. `entryFace` gives the pill and the field their icon and text, and `grantedFace` marks the pill of a session with `/pboard all`.
- **New project** for a folder is one request: `taskbook.project.create` takes the Paseo project id and links it in the store's transaction that creates the project.
- Projects are managed in the board screen's Projects view (`client/projects-view.tsx`): create, rename, change the key, link and unlink folders, archive and restore. Archive asks once more, because it releases the items sessions hold. Archived projects are listed apart with their counts and Restore only. It reads Paseo's projects through `taskbook.paseo-projects` when it opens and again when the folder picker opens, not on every render. Only that list tells a link to a folder Paseo no longer lists from a live one, so no link counts as dangling until it has been read.
- The decisions behind those views are plain functions in `client/projects.ts`, which the suite tests without React: the picker's rows and what it says of a folder linked elsewhere, dangling links, the two parts of the projects list, the board's project filter, a new project's suggested key.
- A `project` screen param that names no project, or an archived one, counts as none: the board shows every project.
- Every item needs a project. Where an item is created without one to take from (the board's New button without a project filter, the Command Center's New note), the user picks one first, or takes the only one there is, or creates the first one (`newItemStart` in `client/projects.ts`). Archived projects do not count there.
- Logs: server output with `paseo plugin logs taskbook`; client errors in the app's own log.

## SDK limits and the designs they force

- **No file picker, drop or paste in plugin client code.** The upload area is an `HtmlFrame` page (`client/upload-page.ts`, its message protocol in the header comment); the host component (`client/attachments.tsx`) forwards the page's calls to the upload RPCs and adds the item's id itself.
- **A frame message over 4 MB is dropped without an error,** so upload chunks stay at 1.5 MB raw (2 MB as base64), one awaited RPC each.
- **The image viewer reads files through `taskbook.attachment.read`,** one chunk per call, images only; the app keeps the last 4 full images in memory. The item view, editor and viewer are modes of one panel (`client/task-view.tsx`), not stacked modals.
- **Sizing a text box from its own reported content size loops on the web,** and the web app replaces the screen with "Minified React error #185" (maximum update depth). The description box computes its height from the text and the box's width instead.
- **In a New workspace item, wrap extra text and the field in one `View`;** as siblings the text becomes a column of its own in the desktop's row of pickers. `useComposer()` throws there. The item gets the chosen Paseo project's id and name but not its root path; a composer pill gets all three from its workspace (`useWorkspace`).
- **No client storage survives on the phone,** so drafts live in the daemon. Drafts, the archive setting and its screen are covered in [the store topic](store.md).

## Composer attachments

Items reach a session through an attachment source (`client.addAttachmentSource`, search RPC `taskbook.attach.search` in `shared/attach.ts`), not a composer item: Paseo 0.20.3 shows a composer item only in a new session's sliders sheet or Agent settings, never in a running session, and gives it no workspace or project. The search gets only the query, on every keystroke, with no project. The agent receives an item's `text` only, as its own text block, so the ticket text must carry everything (`attachedTicket` in `shared/tasks.ts`). Paseo filters and re-sorts the results by its own fuzzy match on key, title and subtitle, so `findAttachable` ranks description-only matches last and sends at most 30. Pressing a chip opens its `paseo://taskbook/` link, which Paseo cannot route, so nothing happens.

## Checking the UI without the app

An agent can drive Paseo's web build headlessly with Playwright against a local daemon: serve the installed web build on a local origin with a fallback to `index.html` (so deep links load), add that origin to the daemon's `daemon.cors.allowedOrigins`, and open it in a persistent browser profile, which connects to the daemon on `localhost:6767`. A 390×844 viewport with `isMobile` stands in for a phone, and `emulateMedia({ colorScheme: "dark" })` gives the dark theme. Changing the daemon's configuration and reloading the plugin need the user's approval (see AGENTS.md). Never type into the orchestrating agent's own composer: test sessions open as tabs in its workspace, so check that the test session is on screen first.

The upload page can be checked without Paseo: put `uploadPage(theme)` into a `sandbox="allow-scripts"` iframe's `srcdoc` in a harness page that answers its `call` messages with `Uploads` and `TaskStore` on a temporary directory. Serve the harness from an http origin; Chromium crashes on a sandboxed `srcdoc` frame inside `about:blank`.
