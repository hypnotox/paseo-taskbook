---
type: Specification
title: Task projects
description: Behavior for taskbook-owned projects linked to Paseo projects, the end of the global board and of undo, agents confined to their own project with /pboard, and manual archive; agreed with the user except for the points marked "to confirm". Read before implementing or reviewing a task of the task-projects epic.
---

# Task projects

**Status:** agreed direction, not implemented. Rules marked *(to confirm N)* were settled while writing this document and still need the user's confirmation; [To confirm](#to-confirm) lists them.

## Basis

A board is a Paseo project today: its id is the Paseo project's id, its name is Paseo's, and a session's board is its workspace's Paseo project. That fails in three cases:

- two checkouts of one repository are two Paseo projects and get two boards;
- a checkout's name is not always the project's name;
- one project can span several repositories.

The change makes projects the taskbook's own and links Paseo projects to them. The same change removes the global board and undo, confines agents to their own project, and adds manual archiving.

## Projects and links

- A project has a name, a key and its own id; its board is its items. A project's id is never a Paseo project id.
- Names are unique without regard to case, among archived projects too. `all`, `own` and `current` cannot be names.
- A project has zero to any number of linked Paseo projects. A Paseo project is linked to at most one project.
- A link stores the Paseo project's last-known name and root path, so a link to a Paseo project that Paseo no longer lists can still be recognized and removed.
- Projects exist only once the user creates them. No request creates one implicitly.
- Every item belongs to exactly one project. There is no global board and no item without a project.

### Managing projects

All of this is done in the apps. Agents have no tool for it.

- The board screen has a projects list that shows every project, also one without items, with its key and its linked folders by root path. Archived projects are listed apart.
- The list offers: create (name, and a key suggested from it), rename, change the key, link and unlink folders, archive and restore.
- The folder picker shows Paseo's projects with their root paths, because two checkouts can share a name, and marks those linked to another project. Linking such a folder moves its link *(to confirm 5)*.
- Where an item is created without a project to take from (the command for a new note, the board's New button without a project filter), the user picks a project first. With no project at all, these places offer creating one.

## A session's project

A session's project is the one linked to its workspace's Paseo project. A session without a workspace uses the Paseo project whose root holds its cwd, the deepest when roots nest. The session has no project when its folder is in no Paseo project, when that Paseo project has no link, or when the linked project is archived.

| The session's folder | Composer pill | New workspace field |
|---|---|---|
| linked to a project | as today, for that project | that project's tasks |
| in a Paseo project without a link | "Link to project" and "New project", the latter prefilled from the Paseo project's name and creating and linking in one step | the same two actions |
| linked to an archived project | names the archived project; offers Restore and linking to another project | the same |
| in no Paseo project | hidden, unless the session holds an item | — |
| no Paseo project chosen yet (New workspace only) | — | hidden |

Linking or creating a project takes effect in running sessions at once: every session has the task tools, and they resolve the session's project on each call.

## Agents

Every interactive session gets the `task_*` tools. The guidance block names the session's project and key, or says the folder has none now and that `task_projects` reports the current state, because the block is written when the session opens and a link can follow later.

### Confinement

A session works on its own project. This is a guardrail against agents wandering across projects, not access control: the database is a file, and the plugin approves reads in the attachments folder for every item.

An item is **accessible** to a session when its project is not archived and the item is in the session's project, or held by the session, or the session has the grant from `/pboard all`.

| Call | Without the grant | With the grant |
|---|---|---|
| `task_list` (default `current`) | the session's project; `mine` lists held items in every project | `current` is the session's project, or every project when it has none; `all` and other projects work |
| `task_search` (default: all it can reach) | the session's project and held items elsewhere | every project |
| `task_read`, `task_update`, `task_delete`, `task_attach` by key | accessible items only | every item |
| `task_create` | the session's project | any project; a session without a project must name one |
| moving an item (`task_update` with `project`) | an accessible item, into the session's project only | any item, into any project |
| `parent`, `produced` keys | must name accessible items | any item |
| `task_projects` | the session's project only | every project, with key, counts and linked folders by root path |

"Every project" and "any project" leave out archived ones, as [Archive](#projects) says.

- A `project` argument is `current`, a project's current or former key as typed, or else a name without regard to case; `all` where the table allows it. Project ids and root paths are not accepted, and ids are no longer shown to agents. Anything else, such as `global`, an id or a path, gets the unknown-project error, which lists the projects the session can name.
- A session without a project and without the grant gets one answer from every tool, worded by cause: the folder is in no Paseo project; or the user can link it or create a project in the app; or its project is archived and the user can restore it. It can still work on items it holds.
- A refusal for an item outside the session's reach names the item's project and says that the user can hand the item over with `/ptask KEY` or widen the session with `/pboard all`, and that the agent can run neither. A refusal for a project names `/pboard all` the same way.
- An item's relations to items the session cannot access (a note's produced items) show the key only.

### Held items

*(to confirm 1)* A session can always read, change, move into its own project, attach to, release and delete an item it holds, in any project that is not archived. This keeps a session from being stranded with an item it holds but may not touch, which would otherwise happen after `/pboard own`, when the user moves a held item, when another session hands one over, and when a handoff successor sits in another folder.

- `/ptask KEY` for an item of another project works without the grant: the user typed it, and the claim makes the session its holder.
- An attached ticket for an item of another project still reaches the agent as text, because Paseo gives the picker no session. The agent's attempt to take it is refused like any item outside its reach.

### `/pboard`

- `/pboard all` grants the current session every project; `/pboard own` takes the grant back. Anything else shows the usage.
- The grant is kept in the plugin's database per session, so it survives a plugin reload and a daemon restart, and is checked on each tool call, so it takes effect at once. The command also sends the agent a short message saying what changed, and the pill shows that the grant is on.
- The grant stays until `/pboard own`. A handoff successor starts with its predecessor's grant, also when the predecessor was archived before the successor was created, as held items are inherited today.
- Sessions that a granted session creates through Paseo do not get the grant. Subagents inside the harness use the session's own tools and so share it.
- Only the app runs the command. As a new session's first message it reaches the agent as text; the guidance tells the agent to ask the user to send it again.

## Archive

### Projects

- Archiving a project takes it and all its items off the board and out of the pickers. It is a state of the project; its items keep their own archive state, so restoring brings back what was on the board before.
- Until it is restored, its items are shown nowhere in the apps; the projects list shows the archived project with its item counts.
- Agents cannot reach an archived project, with or without the grant: it is left out of lists, searches and `task_projects`, it cannot be named as a `project`, and a key of one of its items, also through `/ptask`, is answered with the project's name and that the user can restore it in the app.
- *(to confirm 3)* Archiving releases every item a session holds in the project, and no successor inherits them.
- *(to confirm 3)* Links stay. A folder linked to an archived project can be linked elsewhere, which moves the link; restoring returns the project with the links it still has.
- The automatic archive skips an archived project's items and resumes after a restore.
- Projects cannot be deleted.

### Items

- The apps have an Archive action for an item in any status. The item keeps its status and is released, and no successor inherits it.
- *(to confirm 2)* An archived item comes back to the board through the Restore action, a change to a status that is not final, or a session taking it (`/ptask`, or an assignment by the user or an agent). Any other change leaves it archived, so an archived item is held by nobody.
- Restore keeps the status. A restored item in a final status is archived again by the automatic archive after the set days, counted from the restore.
- The automatic archive of finished items is unchanged.
- *(to confirm 4)* An epic's progress leaves out its tasks that are archived in a status that is not final.
- Archiving an epic leaves its tasks on the board, shown with the archived epic as today.
- Keys of archived items keep resolving. Agents get no archive or restore tool; `task_list` with `archived` lists the archived items they can access.

## History without undo

- The Undo button, its request and the store's revert are removed. History stays a read-only record, and `undone` entries written before stay readable.
- The apps offer no way to revert a change. The old values remain in the database's event records.

## Migration

- A one-off copy of the database is made before the migration runs, under a name the daily rotation does not delete.
- Every board becomes a project with a new id. Its name is the project name stored on its most recently created item, else its key. A name that is reserved, or that several boards would share, gets the key appended: `name (KEY)`.
- Each board that belonged to a Paseo project gets one link to it. The link's name and root path are filled in when Paseo's project list is next read.
- The global board becomes an ordinary project named "Global" with its key and no link when it has, or ever had, an item. Otherwise it is removed.
- Every key that resolved before resolves to the same item after.
- Drafts move to the new ids. An item's draft whose stored project is none or no longer a project takes the item's own project. A new-item draft for a board that is removed or never existed is dropped.
- Event records keep the old board ids as history; nothing resolves them. Items no longer store a project name; it comes from the project. A move still records the names of both projects in its event.

## Acceptance criteria

- With two checkouts linked to one project, a session in either sees the same items and creates items under the same key.
- A populated database from every older schema version migrates so that each old key resolves to the same item, drafts open, history reads, and the hourly archive runs.
- No request, tool call or stale draft creates a project.
- For each row of the confinement table, a test covers a session in its own project, without a project (each of the three causes), and with the grant; plus a held item in another project, an item that moved to another project and is named by its former key, and an item of an archived project.
- The grant is visible in the pill, survives a reopen and a daemon restart, reaches a handoff successor, and does not reach a session the granted one creates.
- A manually archived item in a status that is not final stays archived through an edit of its text and a change to a final status, and comes back through Restore, a change to a status that is not final, and `/ptask`.
- Archiving and restoring a project leaves every item's own archive state as it was.
- The guidance and refusal wording is checked with real sessions, as [the agents topic](../../topics/agents.md) requires, under the rules for test agents in `AGENTS.md`.

## To confirm

Settled while writing, from the design challenge and the review of this document; each changes or adds to what was discussed:

1. **Held items** override confinement, and `/ptask` on another project's key works without the grant. In discussion it was to be refused.
2. **What brings an archived item back:** Restore, a change to a status that is not final, or a session taking it. Today every write to an item in a status that is not final brings it back, which would undo a manual archive on the next edit.
3. **Archiving a project** releases its held items and keeps its links, which can then be moved. Agents cannot reach an archived project at all, also with the grant.
4. **Epic progress** leaves out tasks archived in a status that is not final.
5. **Linking a folder that is linked elsewhere** moves the link without asking.

## Unknown

- Whether a Paseo project keeps its id when it is removed and added again, or its folder moves. The SDK types do not say. A link that breaks this way shows its last-known name and path and is replaced by hand.
- Whether a `/pboard all` that one agent sends to another session as a prompt can run the command. The SDK offers slash commands to app code only, which suggests it arrives as text; this is not verified.
