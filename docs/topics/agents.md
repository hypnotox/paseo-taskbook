---
type: Project Topic
title: Agents
description: What sessions get from the plugin (system-prompt guidance, task_* tools confined to the session's project, the /pboard grant, tool and attachment-read approvals, handoff and release hooks) and how /ptask and attached tickets hand items over; read before changing agent-facing wording, tools, confinement, permissions or session hooks.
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

`agent.open.before` adds the `task_*` tools (`server/agent-tools.ts`) and a short guidance block (`guidance` in `index.server.ts`) to every interactive session; history loads get nothing. Sessions already open get them when they reopen. Plugin tools need `daemon.tools.enabled`. The guidance names the session's project and its key, or says that the folder has no task project now and that `task_projects` reports the current state: the block is written when the session opens, and a link can follow later. It also gives the key formats, the rule to read a mentioned key with `task_read`, what the tools reach and that only the user widens that with `/pboard all` (a session that has the grant when it opens is told that its tools reach every project, since the grant outlives the notice that announced it), how to ingest a note, and how to treat a `/ptask KEY` message, an attached ticket and a `/pboard` message the app did not run. Wording changes here, in the tools' descriptions and in the refusals change agent behavior across five harnesses; check them with real sessions (see [testing](testing.md)).

Tools return errors as tool errors with a message the agent can act on (an unknown key, a status no listed kind can have, an unknown project with the nameable ones listed, an item or project outside the session's reach with what the user can do, an archived item with that the user can restore it) instead of failing the call.

## Projects in the tools

- **A session's project** is the task project linked to its workspace's Paseo project, else to the Paseo project whose root holds its cwd, the deepest when roots nest (`sessionProject` in `server/projects.ts`, which caches Paseo's project list for 15 seconds). It is resolved on each call, so a link made while a session runs takes effect at once. A session has none when its folder is in no Paseo project, when that Paseo project has no link, or when the linked project is archived.
- **A `project` argument** is `current`, a project's current or former key as typed, else a name without regard to case; `all` where a tool lists or searches. The two words are lower-case: `ALL` names the project with that key when there is one. Project ids and root paths name nothing, and no tool prints an id: a project reads `name (KEY)`. Anything else gets the unknown-project error, which lists the projects the session can name by name and key.
- **An archived project is out of every tool's reach, with or without the grant,** and [the store](store.md#archived-projects) owns that, so a new tool gets it without a check of its own. The store's listings leave the project's items out, and resolving or changing one throws `ArchivedProjectError`, which names the project and says that the user can restore it in the app. The tools add two things: `findProject` throws the same error for a `project` argument that names an archived project, and `task_projects` and the unknown-project error list only projects that are not archived. A session in a folder linked to an archived project gets the cause from `noProjectReason`, which names the project; its guidance block reads like that of any session without a project.
- Agents have no tool to create, rename, link or unlink projects, or to set or take back the grant; the user does that in the apps.

## Archived items

- **An archived item is read-only for agents, and [the store](store.md#archive) owns that,** so a new tool gets it without a check of its own. `task_update` (fields, status, `project`, `parent`, `produced`, `assign` with any value), `task_attach` and `task_delete` get `ArchivedItemError`: the item is archived and read-only until it is restored, and the user can restore it in the Paseo app. The user can delete an archived item in the apps; an agent cannot.
- **Reading is unchanged:** `task_read` prints an `archived:` line that says the same, `task_search` marks archived items, and `task_list` with `archived` lists the archived items the session can access, in any status, since the user can archive an item in any status.
- **A key of an archived item still works where another item names it:** as `parent` or in `produced`, which change the naming item only.
- Agents have no tool to archive or restore an item.

## Confinement

A session's tools work on its own project. This is a guardrail against agents wandering across projects, not access control: the database is a file, and the plugin approves reads in the attachments folder for every item. It applies to agents only, so it lives in the tools layer (`server/access.ts`), not in the store: the apps' requests, `/ptask`'s claim among them, are unconfined.

An item is accessible to a session when it is in the session's project, or the session holds it (it is the item's assignee), or the session has the grant from `/pboard all`; never when its project is archived.

| Call | Without the grant | With the grant |
|---|---|---|
| `task_list` (default `current`) | the session's project; `mine` lists held items in every project | `current` is the session's project, or every project when it has none; `all` and other projects work |
| `task_search` (default: all it can reach) | the session's project and held items elsewhere | every project |
| `task_read`, `task_update`, `task_delete`, `task_attach` by key | accessible items only | every item |
| `task_create` | the session's project | any project; a session without a project must name one |
| moving an item (`task_update` with `project`) | an accessible item, into the session's project only | any item, into any project |
| `parent`, `produced` keys | must name accessible items | any item |
| `task_projects` | the session's project only, and that the others are not listed | every project, with key, counts and linked folders by root path |

- **One owner decides.** `guarded` in `server/agent-tools.ts` builds the call's `Access` once (`accessOf`: the session's project, its agent id and its grant, all as they are at that call) and hands it to the tool. A key becomes an item only through `itemOf`, a `project` argument a scope or a target only through `scopeOf` and `targetOf`, and listings filter through `selects`. A new tool must use these and never hand out what it read from the store directly.
- **Held items always work:** a session reads, changes, attaches to, releases, deletes and moves into its own project an item it holds in any project that is not archived. An [archived item](#archived-items) it holds it can only read. `/ptask KEY` for another project's item therefore needs no grant, and neither does assigning one to a session in the app. An attached ticket of another project's item reaches the agent as text, and its attempt to take the item is refused like any other. The rule exists so that no session is left holding an item it may not touch, which would otherwise happen after `/pboard own`, when the user moves a held item to another project, when another session hands one over, and when a handoff successor sits in another folder; keep it when tightening confinement.
- **A session with neither a project nor the grant gets one answer from every tool** (`strandedAnswer`): the cause from `noProjectReason`, that the tools reach only the items it holds, and `/pboard all`. A key that names nothing gets the same answer there. `task_list` with `mine` and the keys of held items still work. `task_projects` gives the answer as its result, not as an error, because the guidance sends such a session there for its state.
- **Refusals say what the user can do.** For an item: its project, the session's project, `/ptask KEY` to hand it over or `/pboard all` to widen the session, and that the agent can run neither; an item named by a former key is answered with its current key. For a `project` argument (another project, or `all`): the session's project and `/pboard all`.
- **Relations to inaccessible items show the key only:** in `task_read`, a task's epic, an epic's tasks and a note's produced items.

## `/pboard`

`/pboard all` (`client/board-command.ts`) gives the current session the grant through `taskbook.grant`; `/pboard own` takes it back; anything else puts the command back into the composer and shows the usage on the pill, as `/ptask` reports its errors (`commandFailed` in `client/notices.ts`). The command then sends the agent a short notice of what changed (`grantNotice`) with `activeTurnBehavior: "queue"`. Only the app runs it: as a new session's first message it reaches the agent as text, and the guidance tells the agent to ask the user to send it again.

- **The grant is per session (agent id) and kept in the database** (`session_grants` as its `all` flag, see [the store](store.md#session-access)), so it survives a plugin reload and a daemon restart. Every tool call reads it, so setting it and taking it back take effect at the next call. It stays until `/pboard own`.
- **The apps get the granted sessions in the pushed board** (`sessionAccess`, with `all`), and a session's pill marks the grant (`grantedFace` in `client/projects.ts`); a granted session's pill shows in any folder.
- **A handoff successor starts with its predecessor's grant.** `agent.create.after` settles it with `inheritAccess` for a session that names a predecessor in its `paseo-continuity.predecessor` metadata. The grant of an archived session stays in the table, so a successor created after the archive still finds it. Hooks are unordered and a successor's first tool call can come before that hook has run, so `accessOf` settles a session without a grant row the same way from the metadata of the calling agent. Settling happens once: what the predecessor gets or loses later does not reach the successor, and `/pboard own` in the successor holds.
- **Sessions that a granted session creates through Paseo do not get it:** they name no predecessor. Subagents inside the harness use the session's own tools and so share it.

## Handing items over

- **`/ptask`** (`client/task-command.ts`) claims the item through `taskbook.claim` in one write, for an item of any project that is not archived, then sends the ticket (`ticketPrompt`) with `activeTurnBehavior: "queue"`. Paseo only logs a failed slash command and clears the composer, so the command puts its text back and posts the error to the session's pill. As a new session's first message the app cannot run it, which is why the guidance covers it. The claim never takes an item out of the archive: it answers an archived item, and an item of an archived project, with the reason `archived` and a message for the user that says what to restore, the item from its view or the project by name.
- **Attached tickets** (`attachedTicket`) carry the take-it-yourself steps, because Paseo tells the plugin nothing about an attachment. The user's message wins over the steps.
- **Holding:** an item another session holds is refused without `takeover` (`HeldError`). `agent.archive.after` releases a session's items; `agent.create.after` hands a successor the items its predecessor held or held when archived, found by paseo-continuity's `paseo-continuity.predecessor` metadata (`predecessorOf`), and its predecessor's [grant](#pboard). Archiving a project releases the items held in it for good, so a successor does not get those, and neither does it get an item the user archived by hand. The hooks' release and handoff also reach an item the automatic archive took while a session held it, and leave it archived.

## Approvals

`agent.permission.before` answers two kinds of request (`server/permissions.ts`):

- **The plugin's own tools,** so `/ptask` and orchestrators do not stall in modes that ask before MCP tools. `ownToolApproval` is copied from paseo-continuity, which is meant to stay standalone; keep the two in step when a harness changes how it asks. Each harness asks in its own shape: Paseo's `request.mcp` (the only shape Antigravity requests have since Paseo 0.20), Claude Code's `mcp__paseo__<tool>`, Antigravity's older `call_mcp_tool`, Codex's server metadata with the tool in the description, and omp's `OMP select` question, which needs the chosen option label rather than a plain allow.
- **Reads of attached files,** so an agent can look at a screenshot without a prompt. `attachmentReadApproval` allows only a request that reads one absolute path which, with symlinks and `..` resolved, lies inside the attachments folder: Paseo's `detail` with `type: "read"`, or without `detail`, Claude's `Read` or Antigravity's `read_file`. Everything else still asks.
