---
type: Project Topic
title: Agents
description: What sessions get from the plugin (system-prompt guidance, task_* tools confined to the session's access, the /pboard access, tool and attachment-read approvals, handoff and release hooks) and how /ptask and attached tickets hand items over; read before changing agent-facing wording, tools, confinement, permissions or session hooks.
paths:
  - 'server/agent-tools.ts'
  - 'server/access.ts'
  - 'server/permissions.ts'
  - 'server/projects.ts'
  - 'client/task-command.ts'
  - 'client/board-command.ts'
  - 'index.server.ts'
---

# Agents

## What a session gets

`agent.open.before` adds the `task_*` tools (`server/agent-tools.ts`) and a short guidance block (`guidance` in `index.server.ts`) to every interactive session; history loads get nothing. Sessions already open get them when they reopen. Plugin tools need `daemon.tools.enabled`. The guidance names the session's project and its key, or says that the folder has no task project now and that `task_projects` reports the current state: the block is written when the session opens, and a link can follow later. It also gives the key formats, the rule to read a mentioned key with `task_read`, what the tools reach (its own project only, its own plus the added projects by key, or every project; the access outlives the notice that announced it) and that only the user changes that with `/pboard KEY…`, `/pboard all` or `/pboard own`, how to ingest a note, and how to treat a `/ptask KEY` message, an attached ticket and a `/pboard` message the app did not run. Wording changes here, in the tools' descriptions and in the refusals change agent behavior across five harnesses; check them with real sessions (see [testing](testing.md)).

Tools return errors as tool errors with a message the agent can act on (an unknown key, a status no listed kind can have, an unknown project with the nameable ones listed, an item or project outside the session's reach with what the user can do, an archived item with that the user can restore it) instead of failing the call.

## Projects in the tools

- **A session's project** is the task project linked to its workspace's Paseo project, else to the Paseo project whose root holds its cwd, the deepest when roots nest (`sessionProject` in `server/projects.ts`, which caches Paseo's project list for 15 seconds). It is resolved on each call, so a link made while a session runs takes effect at once. A session has none when its folder is in no Paseo project, when that Paseo project has no link, or when the linked project is archived.
- **A `project` argument** is `current`, a project's current or former key as typed, else a name without regard to case; `all` where a tool lists or searches. The two words are lower-case: `ALL` names the project with that key when there is one. Project ids and root paths name nothing, and no tool prints an id: a project reads `name (KEY)`. Anything else gets the unknown-project error, which lists every project by name and key for a session with `all`, and the projects in its access for any other.
- **An archived project is out of every tool's reach, whatever the session's access,** and [the store](store.md#archived-projects) owns that, so a new tool gets it without a check of its own. The store's listings leave the project's items out, and resolving or changing one throws `ArchivedProjectError`, which names the project and says that the user can restore it in the app. The tools add two things: `findProject` throws the same error for a `project` argument that names an archived project, and `task_projects` and the unknown-project error list only projects that are not archived. A session in a folder linked to an archived project gets the cause from `noProjectReason`, which names the project; its guidance block reads like that of any session without a project.
- Agents have no tool to create, rename, link or unlink projects, or to change a session's access; the user does that in the apps.

## Archived items

- **An archived item is read-only for agents, and [the store](store.md#archive) owns that,** so a new tool gets it without a check of its own. `task_update` (fields, status, `project`, `parent`, `produced`, `assign` with any value), `task_attach` and `task_delete` get `ArchivedItemError`: the item is archived and read-only until it is restored, and the user can restore it in the Paseo app. The user can delete an archived item in the apps; an agent cannot.
- **Reading is unchanged:** `task_read` prints an `archived:` line that says the same, `task_search` marks archived items, and `task_list` with `archived` lists the archived items the session can access, in any status, since the user can archive an item in any status.
- **A key of an archived item still works where another item names it:** as `parent` or in `produced`, which change the naming item only.
- Agents have no tool to archive or restore an item.

## Confinement

A session's tools work on the projects in its access: its own project plus the projects the user added, or every project with `all` ([the store](store.md#session-access) keeps the access). This is a guardrail against agents wandering across projects, not access control: the database is a file, and the plugin approves reads in the attachments folder for every item. It applies to agents only, so it lives in the tools layer (`server/access.ts`), not in the store: the apps' requests, `/ptask`'s claim among them, are unconfined.

An item is accessible to a session when its access covers the item's project (`accessCovers`): never an archived project, every other one with `all`, else the own project and the added ones. Holding an item does not make it accessible.

| Call | Own project, with or without added projects | With `all` |
|---|---|---|
| `task_list` (default `current`) | the own project; `all` and `mine` cover every project in the access; with no own project, `current` is every project in the access | `current` is the own project, or every project when it has none; `all` and other projects work |
| `task_search` (default: all it can reach) | every project in the access | every project |
| `task_read`, `task_update`, `task_delete`, `task_attach` by key | items of projects in the access | every item |
| `task_create` | a project in the access; a session without a project must name one | any project; a session without a project must name one |
| moving an item (`task_update` with `project`) | an accessible item, into a project in the access | any item, into any project |
| `parent`, `produced` keys | must name accessible items | any item |
| `task_projects` | the projects in the access, and that the others are not listed | every project, with key, counts and linked folders by root path |

An added project that is archived stays in the access and covers nothing until it is restored; refusals still name it.

- **One owner decides.** `guarded` in `server/agent-tools.ts` builds the call's `Access` once (`accessOf`: the session's own project and its place, its agent id, its access and the projects, all as they are at that call) and hands it to the tool. A key becomes an item only through `itemOf`, a `project` argument a scope or a target only through `scopeOf` and `targetOf`, and listings filter through `selects`. A new tool must use these and never hand out what it read from the store directly.
- **A session holds only items within its access.** An agent's change that would break that is refused: `task_update` that assigns an item to another session checks that session's access against the project the item is in once the call is done, moved or not (`assigneeFor`), and a move of an item another session holds checks the holder's access (`checkHolderReaches`); both refusals name the session. The other session is resolved through Paseo first (`sessionPlace` in `server/projects.ts`): one Paseo no longer knows is refused, and a failed Paseo call refuses the change with the failure. The user's changes release instead ([the store](store.md#session-access)), except an assignment: the apps' `taskbook.assign` refuses an item outside the receiving session's access as well (`assignRefusal`), with the project it lacks, and only `/ptask` widens.
- **The backstop** covers changes on Paseo's side, such as a workspace moved to another Paseo project. At every tool call, `releaseLost` releases the items the session holds outside its access as `revoked` events by the system, and the tool's answer, or its refusal, ends with the released keys. It runs only when the session's place is certain: when the workspace lookup fails, `sessionLocation` falls back to the cwd for the tools but leaves no place, and nothing is released.
- **A session with neither a project nor added projects nor `all` gets one answer from every tool** (`strandedAnswer`): the cause from `noProjectReason`, that it can reach and hold nothing, and `/pboard KEY`, `/pboard all` and `/ptask KEY`. A key that names nothing gets the same answer there, and so does `task_list` with `mine`. `task_projects` gives the answer as its result, not as an error, because the guidance sends such a session there for its state.
- **Refusals name the exact command that widens the session,** built from its access: the added projects' keys in the order they were added, archived ones included, then the needed key, as in `/pboard PE HL`; for an item also `/ptask KEY`, and that the agent can run neither. An item named by a former key is answered with its current key. The unknown-project error and `task_projects` give the general form, `/pboard PE KEY` or `/pboard all`.
- **Relations to inaccessible items show the key only:** in `task_read`, a task's epic, an epic's tasks and a note's produced items.

## `/pboard`

`/pboard` (`client/board-command.ts`) sets the current session's access exactly, through `taskbook.access.set`, as the Access row in the session's dialog does by project id ([the apps](paseo-plugin.md)): `own` (its own project only), `all` (every project), or one or more project keys (its own project plus those). Each command replaces the whole access. The client only splits the arguments (`parseBoardCommand`): `own` and `all` are words only in lower case and only alone, so `/pboard ALL` names the project with the key `ALL`, and anything else is keys. The daemon resolves the keys through current and former keys in any case, ignores duplicates, and stores a named own project as added. No argument, a word mixed with keys, an unknown key, or an archived project the access does not have already fails the whole command and leaves the access as it was; the command goes back into the composer with the reason and the usage on the pill, as `/ptask` reports its errors (`commandFailed` in `client/notices.ts`). Only the app runs it: as a new session's first message it reaches the agent as text, and the guidance tells the agent to ask the user to send it again.

- **Narrowing releases in the same write.** The handler asks Paseo where the session is (`holderPlace`) before the store's transaction, only when the session holds items, and `setAccess` releases what it holds outside the new access as the user's `revoked` events ([the store](store.md#session-access)). A Paseo call that fails fails the command without changes, and the error names the session.
- **The agent gets one notice** (`accessNotice`, sent by the app through `setSessionAccess` in `client/store.ts`, for `/pboard` and the Access row alike) with `activeTurnBehavior: "queue"`: what its tools reach now and the released items by key. When sending it fails, the access stays set and the error on the pill, or the dialog's toast, says so.
- **The apps' other changes that release items** (a folder's link, a held item's move) tell each agent that lost items from the daemon, with one queued notice per change (`releaseNotice`): what the user changed, for a link the session's own project now, and the items it lost.
- **The access is per session (agent id) and kept in the database** (`session_grants` and `session_added_projects`, see [the store](store.md#session-access)), so it survives a plugin reload and a daemon restart. Every tool call reads it, so a change takes effect at the next call.
- **The apps get the access in the pushed board** (`sessionAccess`, for every session whose access reaches beyond its own project). A session's pill marks `all` and the keys of the projects added besides its own (`accessFace` in `client/projects.ts`), and a widened session shows its pill in any folder.
- **A handoff successor starts with its predecessor's access.** `agent.create.after` settles it with `inheritAccess` for a session that names a predecessor in its `paseo-continuity.predecessor` metadata. The access of an archived session stays in the tables, so a successor created after the archive still finds it. Hooks are unordered and a successor's first tool call can come before that hook has run, so `accessOf` settles a session without a `session_grants` row the same way from the metadata of the calling agent. Settling happens once: what the predecessor gets or loses later does not reach the successor, and a `/pboard` in the successor holds.
- **Sessions that a widened session creates through Paseo do not get its access:** they name no predecessor. Subagents inside the harness use the session's own tools and so share it.

## Handing items over

- **`/ptask`** (`client/task-command.ts`) claims the item through `taskbook.claim` in one write, for an item of any project that is not archived, then sends the ticket (`ticketPrompt`) with `activeTurnBehavior: "queue"`. Paseo only logs a failed slash command and clears the composer, so the command puts its text back and posts the error to the session's pill. As a new session's first message the app cannot run it, which is why the guidance covers it. The claim never takes an item out of the archive: it answers an archived item, and an item of an archived project, with the reason `archived` and a message for the user that says what to restore, the item from its view or the project by name. **An item of a project outside the session's access widens it instead of being refused:** the same write adds the project to the access, unless the access is `all`, and the ticket says in one sentence that the user added it. The handler asks Paseo where the session is first (`holderPlace`), for its own project; when that fails, the claim goes ahead and adds the item's project unless the access has it already, which at worst keeps the own project after a relink. A refused claim adds nothing.
- **Attached tickets** (`attachedTicket`) carry the take-it-yourself steps, because Paseo tells the plugin nothing about an attachment. The user's message wins over the steps. A ticket of an item outside the session's access reaches the agent as text, and its attempt to take the item is refused like any other.
- **Holding:** an item another session holds is refused without `takeover` (`HeldError`). `agent.archive.after` releases a session's items; `agent.create.after` hands a successor the items its predecessor held or held when archived, found by paseo-continuity's `paseo-continuity.predecessor` metadata (`predecessorOf`), and its predecessor's [access](#pboard). Archiving a project releases the items held in it for good, so a successor does not get those, and neither does it get an item the user archived by hand. The hooks' release and handoff also reach an item the automatic archive took while a session held it, and leave it archived.

## Approvals

`agent.permission.before` answers two kinds of request (`server/permissions.ts`):

- **The plugin's own tools,** so `/ptask` and orchestrators do not stall in modes that ask before MCP tools. `ownToolApproval` is copied from paseo-continuity, which is meant to stay standalone; keep the two in step when a harness changes how it asks. Each harness asks in its own shape: Paseo's `request.mcp` (the only shape Antigravity requests have since Paseo 0.20), Claude Code's `mcp__paseo__<tool>`, Antigravity's older `call_mcp_tool`, Codex's server metadata with the tool in the description, and omp's `OMP select` question, which needs the chosen option label rather than a plain allow.
- **Reads of attached files,** so an agent can look at a screenshot without a prompt. `attachmentReadApproval` allows only a request that reads one absolute path which, with symlinks and `..` resolved, lies inside the attachments folder: Paseo's `detail` with `type: "read"`, or without `detail`, Claude's `Read` or Antigravity's `read_file`. Everything else still asks.
