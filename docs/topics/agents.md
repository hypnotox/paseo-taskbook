---
type: Project Topic
title: Agents
description: What sessions get from the plugin (system-prompt guidance, task_* tools, tool and attachment-read approvals, handoff and release hooks) and how /ptask and attached tickets hand items over; read before changing agent-facing wording, tools, permissions or session hooks.
paths:
  - 'server/agent-tools.ts'
  - 'server/permissions.ts'
  - 'server/projects.ts'
  - 'client/task-command.ts'
  - 'index.server.ts'
---

# Agents

## What a session gets

`agent.open.before` adds the `task_*` tools (`server/agent-tools.ts`) and a short guidance block (`guidance` in `index.server.ts`) to every interactive session; history loads get nothing. Sessions already open get them when they reopen. Plugin tools need `daemon.tools.enabled`. The guidance names the session's project and its key, or says that the folder has no task project now and that `task_projects` reports the current state: the block is written when the session opens, and a link can follow later. It also gives the key formats, the rule to read a mentioned key with `task_read`, how to ingest a note, and how to treat a `/ptask KEY` message and an attached ticket the app did not run. Wording changes here change agent behavior across five harnesses; check them with real sessions (see [testing](testing.md)).

Tools return errors as tool errors with a message the agent can act on (an unknown key, a status no listed kind can have, an unknown project with the existing ones listed) instead of failing the call.

## Projects in the tools

- **A session's project** is the task project linked to its workspace's Paseo project, else to the Paseo project whose root holds its cwd, the deepest when roots nest (`sessionProject` in `server/projects.ts`, which caches Paseo's project list for 15 seconds). It is resolved on each call, so a link made while a session runs takes effect at once. A session has none when its folder is in no Paseo project, when that Paseo project has no link, or when the linked project is archived.
- **A `project` argument** is `current`, a project's current or former key as typed, else a name without regard to case; `all` where a tool lists or searches. Project ids and root paths name nothing, and no tool prints an id: a project reads `name (KEY)`. Anything else gets the unknown-project error, which lists the projects by name and key.
- **`current` in a session without a project** fails with the cause (`noProjectReason`). A named project still works: sessions are not confined to their own project.
- **`task_projects`** lists the projects with key, counts and linked folders by root path, marks the session's own, and says why a session has none.
- **An archived project is out of every tool's reach,** and [the store](store.md#archived-projects) owns that, so a new tool gets it without a check of its own. The store's listings leave the project's items out, and resolving or changing one throws `ArchivedProjectError`, which names the project and says that the user can restore it in the app. The tools add two things: `findProject` throws the same error for a `project` argument that names an archived project, and `task_projects` and the unknown-project error list only projects that are not archived. A session in a folder linked to an archived project gets the cause from `noProjectReason`, which names the project; its guidance block reads like that of any session without a project.
- Agents have no tool to create, rename, link or unlink projects; the user does that in the apps.

## Handing items over

- **`/ptask`** (`client/task-command.ts`) claims the item through `taskbook.claim` in one write, then sends the ticket (`ticketPrompt`) with `activeTurnBehavior: "queue"`. Paseo only logs a failed slash command and clears the composer, so the command puts its text back and posts the error to the session's pill. As a new session's first message the app cannot run it, which is why the guidance covers it. The claim answers an item of an archived project with the reason `archived` and a message for the user that names the project.
- **Attached tickets** (`attachedTicket`) carry the take-it-yourself steps, because Paseo tells the plugin nothing about an attachment. The user's message wins over the steps.
- **Holding:** an item another session holds is refused without `takeover` (`HeldError`). `agent.archive.after` releases a session's items; `agent.create.after` hands a successor the items its predecessor held or held when archived, found by paseo-continuity's `paseo-continuity.predecessor` metadata. Archiving a project releases the items held in it for good, so a successor does not get those.

## Approvals

`agent.permission.before` answers two kinds of request (`server/permissions.ts`):

- **The plugin's own tools,** so `/ptask` and orchestrators do not stall in modes that ask before MCP tools. `ownToolApproval` is copied from paseo-continuity, which is meant to stay standalone; keep the two in step when a harness changes how it asks. Each harness asks in its own shape: Paseo's `request.mcp` (the only shape Antigravity requests have since Paseo 0.20), Claude Code's `mcp__paseo__<tool>`, Antigravity's older `call_mcp_tool`, Codex's server metadata with the tool in the description, and omp's `OMP select` question, which needs the chosen option label rather than a plain allow.
- **Reads of attached files,** so an agent can look at a screenshot without a prompt. `attachmentReadApproval` allows only a request that reads one absolute path which, with symlinks and `..` resolved, lies inside the attachments folder: Paseo's `detail` with `type: "read"`, or without `detail`, Claude's `Read` or Antigravity's `read_file`. Everything else still asks.
