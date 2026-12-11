---
type: Specification
title: Session project access
description: Each session's /pboard access names the projects its agent may reach and hold items from; holding no longer widens it.
---

# Specification: session project access

A session's access decides which projects its agent reaches, and which projects the items it holds may come from. This replaces the rule that a held item is reachable in any project ([agents topic, Confinement](../../topics/agents.md#confinement)). Current behavior is in the [agents](../../topics/agents.md) and [store](../../topics/store.md) topics; this document covers what changes.

## Access

- **State:** a session's access is either `all` (every project that is not archived) or its own project plus a set of added projects. Its own project is always included and is resolved per call, as today. In a folder without a project, the added projects are all it has.
- **One rule:** an agent lists, searches, reads, changes, attaches to, deletes and holds only items in projects its access covers. Holding an item no longer makes it reachable.
- **Invariant:** a session holds only items within its access. A change the plugin makes or is asked to make either widens the access, releases the items, or is refused, as specified below. A change on Paseo's side can break it until the [backstop](#backstop) runs.
- **Archived projects:** an added project stays in the access while it is archived and covers nothing until it is restored. A project that is not in the access already cannot be added while archived.

### Storage

- **Session row:** `session_grants` keeps one row per session whose access was ever set, by the user or by a handoff; its `granted` column is the `all` flag. As today, the row's existence means "set", and session rows are never deleted.
- **Added projects:** a new child table of `(agent_id, project_id)`. Ids, so renaming a project or changing its key keeps the access. Writing an access replaces the session's child rows: `/pboard all` and `/pboard own` leave none, `/pboard HL PE` leaves exactly HL and PE.
- **The own project can be stored as added** when the user names it or the upgrade adds it. It then stays in the access after the folder is relinked to another project.
- **Child rows without a session row** are possible (the upgrade, see [Upgrade](#upgrade)); they count as the access, but not as "set".

### Handoff

A successor starts in its predecessor's workspace, so it has the same own project.

- **Inheriting:** a successor without a session row gets the predecessor's `all` flag and the union of the predecessor's added projects and its own child rows, settled once as the grant is today.
- **Inherited items widen:** an item it takes over (held, or released from the predecessor) whose project its access lacks adds that project. A handoff never releases or refuses an item.

## Setting it

### `/pboard`

| Command | Access afterwards |
|---|---|
| `/pboard own` | own project only |
| `/pboard all` | every project |
| `/pboard HL` | own project plus HL |
| `/pboard HL PE` | own project plus HL and PE |

- **A command sets the whole access;** it never adds to it. `/pboard HL` after `/pboard HL PE` drops PE.
- **Arguments:** `own` or `all` alone, or one or more keys. Keys are current or former, in any case, and duplicates are ignored. `own` and `all` are words only in lower case, so `/pboard ALL` names the project with key `ALL`. A bare `/pboard`, `own` or `all` mixed with keys, an unknown key, or an archived project not already in the access fails the whole command with the usage, and the access stays as it was.
- **Naming the own project** stores it as added (see [Storage](#storage)).

### Tasks dialog

The session's Tasks dialog (from its composer pill) gets an Access row with three choices: Own project, All projects, and Selected, which shows the added projects as chips with a picker to add one and a remove action per chip. Removing the last chip returns to Own project. Archived projects in the access show as archived chips and stay unless removed. A change there writes the same access as the matching `/pboard` command.

- **The dialog lists the open items of the added projects** next to those of the own project, so they can be assigned to the session. With All projects it lists the own project's, as today.
- **In a folder without a project,** New task and New note default to the first added project; the form's project picker offers the others.
- **The pill shows in a folder without a Paseo project** whenever the session's access is `all` or has added projects, as it does for the grant today, and marks a widened access, with the added keys where they fit (the implementer chooses how many).

## Assignment

- **Assigning checks the receiving session's access,** not that of whoever assigns. The daemon enforces it for every path; the apps' buttons only reflect it.
- **In the app:** "Assign to this session" and "Take over" are disabled for an item outside the session's access and say which project it lacks. The Access row is the way to add it. When the app's view of the own project differs from the daemon's, the daemon's refusal is shown.
- **An agent assigning an item to another session** is refused when that session's access does not cover the item's project. A `task_update` that both assigns and moves is checked for the item's final project against its final holder.
- **`/ptask KEY` widens instead:** an item outside the session's access adds its project to the access and claims the item in one write; a refused claim (held without `--take`, archived item or project) adds nothing. The claim's result says the project was added, and the ticket says so.

## Release

Items fall outside a holder's access through these changes. Each releases them at once, records one release event per item, and tells each affected agent, in one notice per change, its new access where that changed and which items it lost.

| Change | Where | Confirmation |
|---|---|---|
| Narrowing the access | `/pboard`, Access row | Access row only |
| Moving a held item to a project outside the holder's access | item editor | yes |
| Linking, relinking or unlinking a folder, including creating a project with a folder, which changes the own project of the sessions in it | Projects view, pill, New workspace field | yes |
| Archiving a project | Projects view | as today |

- **Archived items are released too,** as a session's and a project's archive already do: through `commit`, not `assign`, which refuses archived items.
- **Holders come from the store:** every session named as an item's assignee. Resolving a holder means asking Paseo for the session and then its own project, as `sessionProject` does.
  - A session Paseo no longer knows (`refresh()` returns null) is outside every access: its items are released.
  - A session without a workspace resolves by its cwd; that result is certain.
  - When a Paseo call fails, the change fails, nothing is written, and the error names the session; the user can retry.
- **Paseo is asked before the write:** holders are resolved in the RPC handler or tool, outside the store's transaction, so no write waits on Paseo, as the store topic requires today.
- **Confirmation shows a preview:** the daemon computes the items a change would release and the app lists them. At commit the daemon resolves again and releases what is outside then; the notice lists what was actually released.
- **History:** a release for lost access is a new event type in `EVENT_TYPES`, worded apart from a session's and a project's archive. It leaves `releasedFrom` null, so a successor does not inherit the item. Its actor is the user for a change the user made, and the system for the backstop.
- **If telling an agent fails,** the change stands and the app's error names the sessions that were not told.

### Backstop

A change on Paseo's side, such as a workspace moving to another Paseo project, is noticed at the holder's next tool call: when its own project is resolved with certainty (no Paseo call failed), its held items outside its access are released, and the tool's answer says so.

### Agents

- **An agent cannot move an item another session holds** to a project outside that session's access; the move is refused and names the holder.
- **An agent moving an item it holds** can only move it within its own access, since moves already require the target project to be in reach.

## Agent tools

- **`project` arguments** accept every project in the access. `all` in a listing means every project the access covers.
- **`task_projects`** lists the projects in the access, archived added ones marked as out of reach, and says that others are not listed unless the access is `all`.
- **Refusals name the exact command** that would widen the session, built from its current access, archived added projects included: an item in HL for a session with PE added answers with `/pboard PE HL`, and with `/ptask KEY` for an item. They say that the agent can run neither.
- **A session with neither an own project nor added projects** gets one answer from every tool: the cause from `noProjectReason`, that it can reach and hold nothing, and `/pboard KEY`, `/pboard all` and `/ptask KEY`.
- **Guidance at session open** names the access: own project only, own plus the added projects by key, or every project. Its line about a `/pboard` the app could not run as a first message covers the key form.

## Upgrade

- **Grants carry over:** `granted` 1 stays `all`, 0 stays own only.
- **Held items stay held:** for each session that holds items or is the `released_from` of items, the migration adds those items' projects as child rows, without a session row, so a successor that has not been settled still inherits ([Handoff](#handoff)).
- The migration is a new entry in `server/schema.ts`.

## Apps

- **The pushed board carries the access of every session whose access is not own only** (`all`, or its added project ids), in place of `grantedSessions`.

## Acceptance criteria

- A session in PT with no added projects cannot read HL-5, and the app does not offer to assign it there; `/ptask HL-5` adds HL to its access and the ticket says so.
- `/pboard HL` in a session holding PE-2 releases PE-2, records the new release event, and the agent's one notice names the access and PE-2.
- `/pboard all` then `/pboard HL` leaves own plus HL and releases items of other projects.
- `/pboard ALL` names the project with key `ALL` when one exists; `/pboard XY` with no such project, and `/pboard own HL`, leave the access unchanged and show the usage.
- With HL archived and in the access, removing PE in the Access row keeps HL; refusals still name HL; restoring HL brings its items back into reach.
- In the Access row, removing HL from a session holding HL-5 asks first and names HL-5; adding a project makes its open items appear in the dialog.
- Moving a held item in the editor to a project outside its holder's access asks first and releases it.
- Unlinking or relinking a folder lists the items its sessions would lose and releases them after confirmation; a holder Paseo no longer knows is released; when a Paseo call fails, nothing changes and the error names the session.
- An agent's `task_update` assigning HL-5 to a session without HL is refused; moving another session's held item out of that session's access is refused.
- A workspace moved to another Paseo project on Paseo's side has its held items outside the new access released at its next tool call, and that answer says so.
- `task_projects` in a session with HL added lists the own project and HL only; the guidance at open names both.
- A session in a folder without a Paseo project but with HL added shows the pill, lists HL's open items, and creates new items in HL.
- After the upgrade, every item held before is still held, and every session's tools still reach it.
- A handoff successor has the predecessor's access and items, including items whose projects it gains only by the handoff, and no item is released by the handoff.
