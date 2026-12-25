# Agent guide

`paseo-taskbook` is a Paseo plugin that keeps a task board per project: tasks, epics that group them, and notes for quick ideas. Projects are the taskbook's own, and Paseo's projects are linked to them. You manage the board in the Paseo apps (desktop and phone), and agents read and change it through `task_*` tools. The repository root is the plugin, which Paseo compiles directly: `index.server.ts` and `server/` run in the daemon on Node's type stripping with a SQLite store (`node:sqlite`), `index.client.tsx` and `client/` render React Native UI in every app, and `shared/` holds the contracts both sides use. Subsystem guidance is in `docs/topics/`. Own correctness across desktop, phone and agents as well as the immediate change.

## Repository rules

- Never open, copy into or change the live data directory (`$XDG_DATA_HOME/paseo-taskbook`, by default `~/.local/share/paseo-taskbook`) from tests or probes. Give `TaskStore` paths in a temporary directory.
- Probe Paseo behavior only with throwaway agents and configuration, never by installing, reloading or reconfiguring the user's live plugin or daemon without the user's approval. Paseo test agents are visible to the user: tell the user before creating them, and archive them when the probe ends.
- Keep the Paseo plugin ID `hypnotox-taskbook` stable for settings and app consent. Preserve the separate `taskbook.*` RPC names and `paseo://taskbook/` links.
- Keep all Taskbook operations and data out of shared runtime hooks and checkpoints. Taskbook participates only as a runtime host.
- A schema change is a new entry in `server/schema.ts`'s migrations, never an edit of an existing one; an older plugin refuses a newer database.
- Server code must run under Node's type stripping (no enums or parameter properties). Client code may not import `@getpaseo/client` or `@getpaseo/protocol`.
- Never commit credentials, task data, session data, or machine-specific absolute paths. Docs describe how the plugin and Paseo behave in general, including version requirements; do not record anyone's local setup or run logs.
- Preserve unrelated work. Use Conventional Commits with one concern per commit, through ordinary local `git commit` with the existing Git identity and signing configuration.

## Workflow

This repository uses the AWF workflow skills (or `./awf docs <page>` when native skills are unavailable): at the start of work, run `./awf resolve` for the paths you work on and read every returned topic; load applicable `awf-*` skills as work enters their scope—including `awf-completion` for every change to tracked files, even small fixes. When authoring Markdown under `docs/`, follow `./awf docs knowledge`.

Use installed `agentic-*` skills according to their descriptions for shared engineering methods; that doctrine stays at its [canonical source](https://github.com/hypnotox/agentic-skills) and is not duplicated here.

Edit `AGENTS.md` and `CLAUDE.md` directly; they are author-owned (`./awf docs agents`).

## Commands and gates

- Run `npm ci` with Node 22.18 or newer. Pin the [core library](https://github.com/hypnotox/paseo-plugin-core) by Git tag and `plugin-ci.yml` to that tag's commit. Pin `plugin-release.yml` independently. Commit the lockfile with dependency changes.
- `npm run check`: formatting, lint, types, dead code and tests; CI runs the same. `npm run format` applies formatting and import order. Use `npx vitest run <file>` for narrow feedback while editing.
- `./awf check`: validate the `docs/` knowledge bundle, topic selectors, and generated outputs. After changing the AWF version, run `./awf render` first to refresh the fixed AWF skills and launch infrastructure; rendering never rewrites agent guides or topics.

Before committing, review the full diff, stage the complete change, then run `npm run check` and `./awf check`. AWF checks the working tree, not an isolated staged snapshot.

## References

- [README.md](README.md): user-facing behavior, installation, and data.
- `docs/topics/`: path-routed project knowledge: the store, the Paseo plugin and apps, agents, and testing.
