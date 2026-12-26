# paseo-taskbook

A task board for each of your projects in [Paseo](https://paseo.sh), in the Paseo apps on desktop and phone, shared with your agents. Write down an idea mid-prompt without putting it in the prompt, plan work as tasks and epics, and hand an item to an agent with `/ptask WEB-12` or by attaching it to a message. Agents read and change the same board through `task_*` tools.

Each project has its own board, and every item belongs to one project. A project is the taskbook's own, with its own name and key. Paseo's projects, which are folders such as two checkouts of one repository, are linked to it, and sessions in any linked folder work on the same board. There are three kinds of item:

- **Tasks:** Backlog → Todo → In progress → Review → Done, or Cancelled. **Review means the work is finished and waits for you**: agents set it, you set Done or send it back.
- **Epics** group the tasks of one board, with the task statuses and a progress count.
- **Notes** are ideas written down quickly, to turn into tasks or epics later: Open → Processed, or Discarded.

Part of [paseo-plugins](https://github.com/hypnotox/paseo-plugins), a catalog of published Paseo plugins.

## Requirements

- Paseo Git installation and updates need **npm** on the daemon host and access to GitHub. Paseo installs the pinned [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) library automatically. For a local path install, run `npm ci` in the checkout first.
- **Paseo 0.20.3+** with `pluginsEnabled` and `daemon.tools.enabled` (the agent tools need it).
- The daemon's runtime provides `node:sqlite`.

## Installation

**Switching from `taskbook`?** Disable the old installation first. Back up `~/.paseo/plugin-settings/taskbook/` if present and copy its contents to `~/.paseo/plugin-settings/hypnotox-taskbook/` before installing. Leave the database and attachments in place.

```bash
paseo daemon config set pluginsEnabled true
paseo daemon config set daemon.tools.enabled true
paseo plugin install git:hypnotox/paseo-taskbook
```

Run `paseo plugin ls` to confirm `hypnotox-taskbook` is `running`. **Each app asks once whether to allow the plugin** (desktop and phone separately); until you press Allow there, that app shows no board, pill, `/ptask` or `/pboard`. The agent tools run in the daemon and work without the apps' consent; sessions get them when they next open.

- **Update:** `paseo plugin update hypnotox-taskbook`. A reload restarts the plugin in every app and closes an open item; the editor's text is kept as a draft.
- **Remove:** `paseo plugin remove hypnotox-taskbook`. The database and attached files stay (see [Your data](#your-data)).

Taskbook works independently. When an agent opens, its bundled core joins the [shared runtime](https://github.com/hypnotox/paseo-plugin-core/blob/v0.4.0/runtime.md) and can host other plugins’ modules. Taskbook keeps all board operations, agent tools and access decisions inside the plugin. It sends no Taskbook data through shared hooks or runtime checkpoints.

## Using the board

Open **Tasks** in the sidebar or choose **Open task board** in the Command Center. The sidebar counts items in Review across all projects.

- **Find work.** Choose **Tasks**, **Notes**, **Archived** or **Projects**. Each tab keeps its own search. The project selector includes empty boards. Longer project lists have a search field for names, keys and folders.
- **Review tasks.** Review comes first. Press **By status** to group by epic and **By epic** to switch back. Done and Cancelled start collapsed. Searching for a key or text reveals matches even in closed groups. Clear the search to return to the previous groups.
- **Open an item** by pressing its title. On wide screens the list stays beside the details. On a phone, use **Back** to return to the list. Choosing a status on a row or in the details changes it immediately. **Archive** takes the item off the board (see [Archive](#archive)).
- **Edit an item.** Use the controls below the title to change the status, project, type or parent epic. **Save** applies these changes along with the title and description. **Back** returns to the item and keeps your draft. Attachments, links to tasks and epics, and assignment changes take effect immediately.
- **Change several items.** In **Tasks** or **Notes**, press **Select**, then check rows or use **Select all**. This includes matching rows in expanded groups and matching epic headers. Collapsing a group deselects its hidden rows. **Move to** changes status immediately. **Archive** asks for confirmation because it clears assignments. If any item fails, the whole selection stays unchanged.
- **Capture an idea.** Choose **New task** or **New note**. If the board needs a project, choose one or create your first. Enter a title and press **Add**. Open **Details** to add a description, choose a status, change the destination or set up an epic. Restored drafts open with their details visible.
- **Work from a session.** The pill above the composer shows the current item's key or **Tasks** with the project's open count. Open it to capture an item, search the listed work, expand [**Access**](#pboard) or go to the **Board**. Assignments come first, followed by open tasks and epics in the session's project and any individually added projects. With all-project access, use **Board** for work beyond assignments and the folder's own project.
- **Hand off work.** Open an item in the session dialog to **Assign to this session**, **Take over**, **Unassign** or **Insert in prompt**. Inserting adds a reference like `WEB-12 ("Title")` to the composer. If the session lacks access, the disabled assignment controls identify the missing project. The New workspace page also has a **Tasks** field for the chosen folder (see [Projects](#projects)).
- **Drafts:** the editor keeps unsaved text in the daemon, so a plugin reload, an app restart or an accidental close loses at most the last half second of typing, and the desktop app and the phone share it. Reopening the item restores it with **Discard** to go back; Save, Delete and Discard clear it.
- **History:** an item's changes show newest first with who made them (you, a session, or Paseo). The apps cannot revert a change; the old values stay in the database's event records (see [Your data](#your-data)). A deleted item is gone with its history.

### Projects

**Projects** lists each active project with its key and counts of items and linked folders. Search by name, key or folder. Choose **Show tasks** to open that board with a clear task search. Choose **Manage** to see the next numbers, linked paths and settings for one project.

- **Create one** with **New project** there: give it a name; the key is suggested from the name and can be changed (see [Keys](#keys)). A name is unique without regard to case, and `all`, `own` and `current` are not allowed.
- **Link a folder** lists Paseo's projects with their root paths, because two checkouts can share a name. A project takes any number of folders. A folder has one project: picking one that is linked to another project moves it. The list says which project a folder is linked to, and whether that project is archived.
- **Unlink** removes a folder's link. A link to a folder Paseo no longer lists shows what was last known of it and has **Remove**.
- **Linking, moving or removing a link releases** the items that the folder's sessions hold and that their access no longer covers once their own project changes, the same everywhere you link a folder (here, in a session's pill and on the New workspace page, also with **New project** for a folder). When that would release items, the app lists them first and asks **Really link?** (or unlink, move the link, create and link); otherwise it changes the link at once. Items of a session Paseo no longer knows are released too. The agents that lost items get a short message, which waits for a running turn; if one could not be told, the change stands and the app says which. If Paseo cannot say where a session that holds items is, nothing changes and the app names that session.
- **Rename** and **Change key** edit the value in place for all the project's items. Save or cancel the edit before linking another folder or archiving the project.
- **Default access** configures which other projects sessions in this project reach by default: **Own project**, **All projects**, or **Selected** (directed and non-transitive: A → B does not grant B → A, and A → B → C does not grant A → C). Sessions whose access has not been overridden follow it live. Narrowing it asks first when it would release items held by those sessions, releases them, and notifies their agents; widening releases nothing. An archived target stays listed as archived until you restore or remove it.
- **Archive project** takes the project and all its items off the board until you restore it. Its items are then shown nowhere in the apps: not on the board, in the pickers, under **Archived**, or in the composer's attachment search. Agents cannot reach it either (see [Agent tools](#agent-tools)). Items that sessions hold in it are released, and no session that continues another gets them back; if the project had widened default access and linked folders, cross-project items held via that default are previewed, released, and their agents told in the same step. The automatic archive leaves its items alone meanwhile. A project cannot be deleted.
- **Archived projects** are listed apart, below the others, each with its item counts, any configured default access, and **Restore**. Restoring brings the project back as it was: every item on the board or in the archive as before, with its folders and default access intact. An archived project keeps its name and keys, so no other project can take them.

In a folder that is a Paseo project without a link, the session's pill reads **Link project**, and so does the field on the New workspace page. Both open the same choice: **Link to project** links the folder to an existing project, and **New project** creates one, named after the folder unless you change it, and links the folder in the same step. Sessions already running in the folder work on the project from then on. A folder that is in no Paseo project has nothing to link, so there the pill shows only while the session holds an item or its [access](#pboard) reaches beyond its own project; its dialog then lists the added projects' items, and **New task** and **New note** start in the first added project. The New workspace field appears once a folder is chosen.

A folder linked to an archived project keeps its link, but its sessions have no project. There the pill and the New workspace field name the archived project and offer **Restore**, or linking the folder to another project. That moves the link, and restoring the archived project later does not bring it back.

#### With Better Projects

When [Better Projects](https://github.com/hypnotox/paseo-better-projects) also runs in this app on the same host, Taskbook can use its project keys and tree. Both plugins still work independently.

- In **Projects → New project**, choose an unlinked folder with an available key to fill in the name and key. You can edit both before **Create and link**. Creating a project from a folder’s **Link project** dialog uses the same suggestion. An incompatible or reserved key falls back to the usual name-based suggestion.
- **Link project** highlights an existing board matching the folder’s key, including a former key. **Link a folder** puts matches first. You choose what to link. Changing a key later leaves the other plugin’s key and existing links alone.
- **Projects → Manage** shows the nearest linked parent and children through virtual folders and projects with no active board. Select a parent in **Tasks** or **Notes** and turn on **Include descendants** to see all linked descendants, each board once. Rows show their project and new items still start in the parent. **Archived** keeps its own single-project or all-projects filter.
- For agent access, open the source board’s **Default access → Selected** and add the parent or individual children. **Add direct children** adds the remaining direct children together when there are several. These are one-time selections. Moving a project or linking a new child leaves those selections alone. Set the other direction separately if needed.

### Epics and notes

- **Epics:** **New task → Details → Epic**; **Task** and **Epic** turn an item into the other while it has no tasks. Put a task in an epic of the same board under **Epic** in its editor. Progress counts done tasks out of all but cancelled ones (`Epic · 3/7`); [archived tasks](#archive) count when they are done. A task moved to another board leaves its epic, and an epic that moves or is deleted leaves its tasks without one.
- **Notes:** capture one with **New note** in a session's dialog, on the board, or in the Command Center. Processing links a note to the tasks and epics it produced (**Produced**, with **Link**); they show `From note WEB-n3`. `/ptask WEB-n3` hands a note to an agent to work through with you.

### Attachments

Saved tasks, epics and notes take files of up to **50 MB** each (a new item needs **Add** first): **Image…** or **File…**, dropping files on the area, or pasting (a copied screenshot works). Images are shrunk before sending: re-encoded as WebP with the long side at most 2560 px; GIFs, SVGs and images that are already small go as they are. Images show as previews; pressing one opens it at full resolution with 1:1 zoom and Previous/Next. **Remove** deletes the file. Moving an item or renaming its board's key keeps its files; **deleting the item deletes them.**

### Archive

Items leave the board in two ways:

- **Automatically:** Done and Cancelled tasks and epics, and Processed and Discarded notes, once their status has not changed for **14 days**; change it to 3, 7, 30, 60 or 90 days, or Never, in *Settings → Plugins → Taskbook*. The plugin checks at start, hourly, and when the setting changes.
- **By hand.** Use **Archive** in an item's view or on a board selection. Each item keeps its status and loses its assignment. Restoring it or continuing the session does not bring the assignment back.

**Archived** on the board lists archived items, 50 at a time. **An archived item is read-only until you restore it:** it opens with its history, but nothing about it can be changed in the apps or by agents, and no session can take it, `/ptask` included. Its view offers **Restore** and **Delete**.

- **Restore** puts the item back on the board with its status unchanged, and is the only way back. A restored item in a final status is archived again once the set days have passed since the restore.
- **An epic's progress** keeps counting its archived tasks that are done, and leaves out those archived in a status that is not final, as it does cancelled ones. An archived epic's tasks stay on the board and still name it.
- The automatic archive does not unassign an item: it still shows the session that held it, which cannot be changed until you restore it.

### Keys

A task's or epic's key is its project's key and a number, `WEB-12`; a note's has an `n`, `WEB-n3`. **Numbers are never reused**, not after a delete or a move.

- **Project keys are upper-case:** `web-12` is not a key, and `/ptask` and the tools refuse it. The note marker may be typed `N`.
- **A new project gets a suggested key** from its name: the initials of a multi-word name (`paseo-continuity` → `PC`), else its first three letters (`webshop` → `WEB`). Change it when you create the project, or later with **Change key** under **Projects** on the board: 1–10 letters and digits, starting with a letter.
- **Old keys keep working.** A project keeps its former keys reserved, and an item moved to another project keeps answering to its old key.

## Handing items to agents

**Start the message with `/ptask` or `/pboard`.** Paseo ignores leading spaces and blank lines. If you write a sentence first, the command goes to the agent as ordinary text even on a new line. Put any instructions after `/ptask WEB-12` on the same line or on the lines below.

### /ptask

`/ptask WEB-12 [instructions]` in a session's composer assigns the item to that session, sets a task or epic In progress (a note keeps its status), and sends the agent the whole ticket: key, title, kind, status, project, epic, description, the names of attached files, your instructions, and what to do. For a task or epic that is **run it**: orient, ask if anything is unclear, otherwise work, keep the item current, and set Review when done. For a note it is **ingest it**: discuss it with you, create the tasks or epics it calls for, and set it Processed with links to them, or Discarded once you agree.

- **An item another session holds is refused** with that session's name; `/ptask WEB-12 --take` takes it over. Running it again in the holding session only resends the ticket. The message waits for a running turn instead of interrupting it.
- An unknown or malformed key changes nothing: the error shows as a toast and the command goes back into the composer. The same goes for an archived item, which you restore first, and for an item of an archived project, which is refused with the project's name.
- **As a new session's first message** the app cannot run `/ptask` (the session does not exist yet), so the agent receives the text; its system prompt tells it to take the item itself.
- **An item of a project outside the session's access adds that project to it** in the same step, and the ticket tells the agent so. A refused `/ptask` adds nothing, and with [`/pboard all`](#pboard) nothing needs adding.
- **Assigning from the apps checks the receiving session's access:** an item whose project it lacks is refused with the project to add. `/ptask` adds the project instead.
- **Moving a held item** in the editor to a project its session's access does not cover releases it: the app asks first, and the agent is told.
- **Assignment follows the session.** Archiving a session releases its items. A session that continues another through [paseo-continuity](https://github.com/hypnotox/paseo-continuity)'s `handoff_session` takes over its predecessor's items, and its access gains their projects.

### /pboard

A session's agent works on the projects in the session's access: by default its own project (the one its folder is linked to) plus whatever **Default access** that project configures, or an explicit per-session override set with `/pboard` or by expanding **Access** in the session's dialog: **Project default** (shown when the project has a widened default or the session is pinned to its own project), **Own project**, **All projects**, or **Selected**, which shows the added projects as chips with a remove action and a list to add one from. Removing the last chip leaves **Own project** selected (following the project's default when no separate **Project default** chip is shown, or staying pinned to own-only when one is), and an archived project explicitly added to the session shows as an archived chip until you remove it.

| Command | The agent works on |
|---|---|
| `/pboard default` | its own project's configured default access (live) |
| `/pboard own` | its own project only (overrides project default) |
| `/pboard all` | every project |
| `/pboard WEB` | its own project and WEB |
| `/pboard WEB API` | its own project, WEB and API |

- **Each command sets the whole access:** `/pboard WEB` after `/pboard WEB API` drops API. Keys can be current or former and typed in any case. `own`, `default` and `all` are commands only in lower case, so `/pboard ALL` or `/pboard DEFAULT` names a project with that key. Naming the session's own project keeps it in the access after its folder is linked to another project.
- **A command it cannot carry out changes nothing:** no argument, `own`, `default` or `all` together with keys, an unknown key, or an archived project that is not in the access already. The reason and the usage show as a toast, and the command goes back into the composer. An archived project already in the session's access stays in it and covers nothing until you restore it.
- **Narrowing releases.** The items the session holds in projects it no longer reaches are released in the same step, and their history says why. The Access row lists them first and asks **Really change the access?**. If the session holds items and Paseo cannot say where it is, nothing changes and the toast says why.
- **It applies to the one session** and takes effect at the agent's next tool call. The agent gets a short message with its access and any items it lost, which waits for a running turn. Whenever a session's effective access reaches beyond its own project (via `/pboard` or its project's default), the session's pill ends in **· all** or in the added keys, such as **· +WEB API**, and how many more there are.
- **It stays until you change it,** over a plugin reload and a daemon restart. A session that continues another through `handoff_session` starts with its predecessor's access. Sessions that the agent creates through Paseo do not get it.
- **Only you can run it.** Agents have no tool for it. As a new session's first message the app cannot run it, so the agent receives the text and asks you to send it again.
- **This is a guardrail against agents wandering across projects, not access control:** the database is a file an agent could read.

### Attaching items to a message

**+ → Attach task or note** in any composer (New workspace, a new session, or a running one) searches the unfinished tasks and epics and open notes of every board by key or words (without a query, the 30 most recently changed items), and adds the picked items as chips. The agent receives each item's ticket with the same steps as `/ptask` and takes the item itself; **your message comes first**, so "only discuss it" or "don't take it" overrides the steps. If another session holds the item, the agent leaves it and tells you. The search covers every project, but an agent cannot take an item outside its session's access: it tells you the `/ptask` or `/pboard` command that hands the item over or adds its project.

Paseo filters the results again on key, title and the subtitle line, so a word that occurs only in an item's description usually finds nothing.

### Agent tools

Every interactive session gets these tools and a few lines in its system prompt about the board, its project's key, what the tools reach, and how to treat keys, `/ptask`, `/pboard` and attached tickets. The plugin approves its own tools, and agents' reads of attached files, in harness modes that ask first.

| Tool | Does |
|---|---|
| `task_list` | Lists items, newest change first: by default the session project's tasks and epics in Backlog, Todo or In progress (Review excluded). `kind`, `status`, `mine` and `project` narrow or widen it; `archived` lists the archived items instead, in any status. |
| `task_search` | Finds items whose key, title or description contains every query word, in every status and kind, archived ones too. |
| `task_read` | One item by key with its description, assignee, epic or tasks and progress, produced items, former keys, last changes, and attached files with their paths. |
| `task_create` | Adds a task, epic or note to the session's project, or to another project in its access. |
| `task_update` | Changes the fields passed, including `assign` (`me`, `none` or a session id), `parent`, a note's `produced` links and `project`, which moves the item. Taking a held item needs `takeover`. |
| `task_attach` | Copies a local file to an item. |
| `task_delete` | Deletes an item for good, with its files. |
| `task_projects` | Shows the projects in the session's access with their keys, counts of open tasks and notes, and linked folders, an archived one marked as out of reach, or says why the session has none. |

**The tools work on the projects in the session's [access](#pboard)** and nothing else, also for the items the session holds. Other projects' items are not listed or found, a key of one is refused with the `/ptask` or `/pboard` command that would let the agent reach it, and so is naming another project; `all` in `task_list` and `task_search` means every project in the access. A related item of another project, such as what a note produced, shows as its key alone. An item moves only between projects in the access, and an agent cannot hand an item to a session whose access lacks its project; it tells you the `/pboard` or `/ptask` command to type in that session instead.

**With projects added by [`/pboard`](#pboard) or its project's [Default access](#projects)** `project` names them too, and `task_projects` lists them. **With `all` access** the tools work on every project: `project` takes `all` or any project's key or name in `task_list` and `task_search`, `task_search` covers every project by default, `task_create` and a move take any project, and `task_projects` lists them all and marks the session's own.

**A session without a project**, because its folder is in no Paseo project, or is not linked, or its project is archived, works on the projects you added to its access only. Without any, every tool answers with that reason, and the session can reach and hold nothing until you link the folder, restore the project, or run `/pboard KEY`, `/pboard all` or `/ptask KEY`.

**If a session's folder changes project on Paseo's side,** the items it holds outside its access are released at the agent's next tool call, and that answer says so.

**An archived item is read-only for agents too.** They still list, find and read it, but `task_update`, `task_attach` and `task_delete` refuse it and say that you can restore it. Agents have no tool to archive or restore an item.

An archived project is out of the tools' reach until you restore it, also with `all` access. They leave it and its items out of every list and search (`task_projects` still names an archived project explicitly added to a session's override, as out of reach, while archived targets of a project's default access are omitted until restored), and answer its name, or a key of one of its items, by saying that it is archived and that you can restore it. A session in a folder linked to it has no project of its own.

## Your data

The daemon keeps all board data in one SQLite database, `$XDG_DATA_HOME/paseo-taskbook/taskbook.db` (by default `~/.local/share/paseo-taskbook/`), with attached files beside it in `attachments/`. The archive setting lives in Paseo's plugin settings. Every app subscribes to the daemon, so the desktop app, the phone and agents see the same board live.

You can read or edit the database with `sqlite3` while the plugin runs. Agents' tools see a hand edit at once; the apps see it with the next change made through the plugin. Keep write transactions short: the plugin waits at most a second for a lock, then its change fails. A hand edit writes no history. Every change made through the plugin is a row in the `events` table, with the changed fields' old and new values as JSON in `changes`. The rules the plugin keeps that SQLite does not check are in [docs/topics/store.md](docs/topics/store.md).

### Backups and restoring one

The plugin copies the database once per calendar day to `backups/taskbook-<date>.db`, at start and at the first hourly check after midnight, and keeps the newest 7. To restore a copy while the plugin runs:

```bash
cd ~/.local/share/paseo-taskbook
sqlite3 taskbook.db ".restore 'backups/taskbook-<date>.db'"
```

This replaces everything, the number counters too, so numbers given out since the copy can be given out again. **The copies hold the database, not the attached files**: after a restore, files attached since stay in `attachments/` without a row, and attachments removed since come back as rows whose files are gone. Copy `attachments/` yourself to keep them in step. To revert one item's change, look up the old value in its `events` rows and set it again in the app.

### Going back to an older version

A version with a new database schema migrates the database when it first opens it, and an older version then refuses to open it. Before it migrates, the plugin copies the database to `backups/taskbook-schema-<n>.db`, where `<n>` is the schema version the copy holds. The daily rotation leaves that copy alone, so delete it yourself once you no longer need it.

Check the installed ID with `paseo plugin ls` before restoring. On Paseo 0.22.4, `update --ref` keeps that ID even for revisions with an older manifest ID. If the listing still shows `taskbook`, use that ID in the command below.

To go back, restore that copy (or an older day's) with `.restore` as above, then switch to the older version with `paseo plugin update hypnotox-taskbook --ref <tag or commit>`. Items and changes made since are lost.

## Development

Development requires **Node.js 22.18+** and local loopback access for runtime tests.

```bash
npm ci
npm run format    # apply formatting and import order
npm run check     # format, lint, typecheck, dead code, tests
./awf check       # docs and workflow files
```

See [AGENTS.md](AGENTS.md) for contributor rules and `docs/topics/` for how the plugin works inside.

## Releases

Taskbook has its own version. Before 1.0, use `npm version minor --no-git-tag-version --ignore-scripts` for features or replace `minor` with `patch` for fixes. Run `npm run check` and `./awf check`, then commit just the package and lockfile version changes.

Create an annotated `vX.Y.Z` tag on that commit with the release notes in its message. Pushing the tag publishes a [GitHub release](https://github.com/hypnotox/paseo-taskbook/releases) after CI passes and the tag matches both files.

## License

[AGPL-3.0-only](LICENSE). See [NOTICE](NOTICE).
