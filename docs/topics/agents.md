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

`agent.open.before` adds the `task_*` tools (`server/agent-tools.ts`) and a short guidance block (`guidance` in `index.server.ts`) to every interactive session; history loads get nothing. Sessions already open get them when they reopen. Plugin tools need `daemon.tools.enabled`. The guidance names the session's project and board key, the key formats, the rule to read a mentioned key with `task_read`, how to ingest a note, and how to treat a `/ptask KEY` message and an attached ticket the app did not run. Wording changes here change agent behavior across five harnesses; check them with real sessions (see [testing](testing.md)).

Tools return errors as tool errors with a message the agent can act on (an unknown key, a status no listed kind can have, an ambiguous project with the known ones listed) instead of failing the call. A session's project is its workspace's project, else the project whose root holds its cwd (`server/projects.ts`, which caches Paseo's project list for 15 seconds).

## Handing items over

- **`/ptask`** (`client/task-command.ts`) claims the item through `taskbook.claim` in one write, then sends the ticket (`ticketPrompt`) with `activeTurnBehavior: "queue"`. Paseo only logs a failed slash command and clears the composer, so the command puts its text back and posts the error to the session's pill. As a new session's first message the app cannot run it, which is why the guidance covers it.
- **Attached tickets** (`attachedTicket`) carry the take-it-yourself steps, because Paseo tells the plugin nothing about an attachment. The user's message wins over the steps.
- **Holding:** an item another session holds is refused without `takeover` (`HeldError`). `agent.archive.after` releases a session's items; `agent.create.after` hands a successor the items its predecessor held or held when archived, found by paseo-continuity's `paseo-continuity.predecessor` metadata.

## Approvals

`agent.permission.before` answers two kinds of request (`server/permissions.ts`):

- **The plugin's own tools,** so `/ptask` and orchestrators do not stall in modes that ask before MCP tools. `ownToolApproval` is copied from paseo-continuity, which is meant to stay standalone; keep the two in step when a harness changes how it asks. Each harness asks in its own shape: Paseo's `request.mcp` (the only shape Antigravity requests have since Paseo 0.20), Claude Code's `mcp__paseo__<tool>`, Antigravity's older `call_mcp_tool`, Codex's server metadata with the tool in the description, and omp's `OMP select` question, which needs the chosen option label rather than a plain allow.
- **Reads of attached files,** so an agent can look at a screenshot without a prompt. `attachmentReadApproval` allows only a request that reads one absolute path which, with symlinks and `..` resolved, lies inside the attachments folder: Paseo's `detail` with `type: "read"`, or without `detail`, Claude's `Read` or Antigravity's `read_file`. Everything else still asks.
