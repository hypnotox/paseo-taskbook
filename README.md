# paseo-taskbook

Manage work in the [Paseo](https://paseo.sh) apps on desktop and phone. Capture an idea mid-prompt, plan tasks and epics, and hand work to an agent with `/ptask WEB-12` or by attaching a ticket. Agents use the same boards through `task_*` tools.

Create a **project board** for one Paseo project or a **meta board** for shared work or standalone ideas. Every item belongs to one board and keeps its key wherever you view it.

- **Tasks:** Backlog → Todo → In progress → Review → Done, or Cancelled. **Review means the work is finished and waits for you**: agents set it, you set Done or send it back.
- **Epics** group related tasks, with the task statuses and a progress count.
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

- **Update** with `paseo plugin update hypnotox-taskbook`. A reload restarts the plugin in every app and closes open items. Save your changes first.
- **Remove:** `paseo plugin remove hypnotox-taskbook`. The database and attached files stay (see [Your data](#your-data)).

Taskbook works independently. When an agent opens, its bundled core joins the [shared runtime](https://github.com/hypnotox/paseo-plugin-core/blob/v0.4.0/runtime.md) and can host other plugins’ modules. Taskbook keeps all board operations, agent tools and access decisions inside the plugin. It sends no Taskbook data through shared hooks or runtime checkpoints.

## Using the board

Open **Tasks** in the sidebar or choose **Open task board** in the Command Center. The sidebar counts items in Review across all projects.

- **Find work.** Choose **Tasks**, **Notes**, **Archived** or **Boards**. Each tab keeps its own search. The board selector includes empty boards. Longer lists have a search field for names, keys and folders.
- **Review tasks.** Review comes first. Press **By status** to group by epic and **By epic** to switch back. Done and Cancelled start collapsed. Searching for a key or text reveals matches even in closed groups. Clear the search to return to the previous groups.
- **Open an item** by pressing its title. On wide screens the list stays beside the details. On a phone, use **Back** to return to the list. Choosing a status on a row or in the details changes it immediately. **Archive** takes the item off the board (see [Archive](#archive)).
- **Edit an item.** Use the controls below the title to change the status, board, type or parent epic. **Save** applies these changes along with the title and description. **Back** returns to the item and keeps your draft. Attachments, links to tasks and epics, and assignment changes take effect immediately.
- **Change several items.** In **Tasks** or **Notes**, press **Select**, then check rows or use **Select all**. This includes matching rows in expanded groups and matching epic headers. Collapsing a group deselects its hidden rows. **Move to** changes status immediately. **Archive** asks for confirmation because it clears assignments. If any item fails, the whole selection stays unchanged.
- **Capture an idea.** Choose **New task** or **New note**. Choose a destination board if prompted. Enter a title and press **Add**. Open **Details** to add a description, choose a status, change the destination or set up an epic. Restored drafts open with their details visible.
- **Work from a session.** The pill above the composer shows the current item's key or **Tasks** with an open task count. Open it to capture an item, search the listed work, expand [**Access**](#pboard) or go to the **Board**. Assignments come first, followed by open tasks and epics on accessible boards.
- **Hand off work.** Open an item in the session dialog to **Assign to this session**, **Take over**, **Unassign** or **Insert in prompt**. Inserting adds a reference like `WEB-12 ("Title")` to the composer. If the session lacks access, the disabled assignment controls identify the missing project. The New workspace page also has a **Tasks** field for the chosen folder (see [Boards](#boards)).
- **Drafts.** The editor sends a draft to the daemon after you pause typing for half a second. Reopening the item on desktop or phone restores the last draft the daemon received. Save, Delete and Discard clear it.
- **Reconnecting.** If the daemon restarts, Taskbook automatically reconnects and refreshes the board. If you were saving when the connection dropped, check the item before trying again. Taskbook never resends edits on reconnect.
- **History:** an item's changes show newest first with who made them (you, a session, or Paseo). The apps cannot revert a change; the old values stay in the database's event records (see [Your data](#your-data)). A deleted item is gone with its history.

### Boards

Open **Boards → New board**. Boards are created manually. Give each a name and a unique key. You can rename it or change its key later in **Manage**.

| Board | Paseo projects | How to use it |
|---|---|---|
| Project | Exactly one | Pick a folder without a project board. **Replace folder** changes which folder owns this board. |
| Meta | Any number, including none | Start empty. Use **Manage → Link a folder** to associate projects. A folder can join several meta boards, even without a project board. |

For a folder without a project board, you can also create a board or link an existing meta board from the session pill or New workspace. Search the directory by board name, key or folder. **Show tasks** opens a board with a clear task search.

**Shared planning.** Suppose a Launch meta board links the Web and API folders. Launch has its own tasks, epics and notes. Turn on **Include project tasks** or **Include project notes** to see Web and API items alongside them. The combined view includes each active project board once. New items still start on Launch. Other meta boards linked to Web stay separate.

**Where new work goes.** In a session, new items start on the folder’s project board. Use **Make default** beside a folder on a meta board to send new work there instead. For example, link two checkouts to one meta board and make it the default for both. **Reset default** returns to the project board. If there’s no accessible default, choose a board when creating an item. This preference never grants access.

**What agents can reach.** A session starts with the active boards linked to its folder. Sharing Launch gives Web agents access to Launch, while API stays separate. **Default access** on each linked board can grant additional boards to sessions in all its linked folders. These grants work one way and stop after one step. See [session overrides](#pboard).

**Removing links.** Unlinking a meta board or replacing a project board’s folder can detach tasks from epics and release assignments that agents lose access to. The app lists affected relationships and assignments for confirmation. Tasks stay on their boards. Reconnecting a folder does not recreate lost relationships. If Paseo cannot locate a holder, the change fails. Agents that lose assignments get a notice, and the app reports any delivery failure.

**Archive board** hides a board and its items and releases its assignments. It also removes that board’s access grants until **Restore**. Archived boards keep their names, keys, links and each item’s archive state. An archived project board reserves its folder. An archived meta board’s saved creation preference resumes on restore unless replaced. Board deletion is unavailable.

**Upgrading existing boards.** A board with one linked folder becomes a project board. Other boards become meta boards. Existing shared boards stay the creation default for each linked folder. Keys, items and history stay in place.

#### With Better Projects

When [Better Projects](https://github.com/hypnotox/paseo-better-projects) runs in the same app on the same host, Taskbook can suggest a folder’s key when it is available. You can edit the suggestion before creating the board.

**Boards → Manage** shows a project board’s nearest parent and children through virtual folders and projects without active boards. In **Tasks** or **Notes**, select a project board and choose **Include descendants** to include its subtree. **Archived** keeps its own single-board or all-boards filter. Selecting a parent or **Add direct children** under **Default access → Selected** saves those specific grants. Later tree changes leave them alone.

### Epics and notes

- **Epics.** Choose **New task → Details → Type → Epic**. A task can have one epic, either on its own board or, for a project task, on an associated meta board. For example, a Launch epic can group a Web task and an API task. Progress counts done tasks across those boards, excluding cancelled tasks, unfinished archived tasks and tasks on archived boards. Moves preserve eligible relationships. Deleting an epic leaves its tasks in place without it. An epic with tasks must stay an epic.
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

- **Board keys are upper-case:** `web-12` is not a key, and `/ptask` and the tools refuse it. The note marker may be typed `N`.
- **A new board gets a suggested key** from its name: the initials of a multi-word name (`paseo-continuity` → `PC`), else its first three letters (`webshop` → `WEB`). Change it when you create the board, or later with **Change key** under **Boards** on the board: 1–10 letters and digits, starting with a letter.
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

Expand **Access** in a session’s dialog or use `/pboard` to set its reach. **Folder default** follows [board associations and grants](#boards) as they change. **Selected** shows additional boards as removable chips. An archived selection stays listed but is unavailable until restored.

| Command | The agent works on |
|---|---|
| `/pboard default` | All active boards linked to this folder and their explicit grants |
| `/pboard own` | Only the folder’s project board, or no boards if it has none |
| `/pboard all` | Every active board |
| `/pboard WEB API` | The project board if present, plus exactly WEB and API |

- **Each command sets the whole access:** `/pboard WEB` after `/pboard WEB API` drops API. Keys can be current or former and typed in any case. `own`, `default` and `all` are commands only in lower case, so `/pboard ALL` or `/pboard DEFAULT` names a project with that key. Naming the session's own project keeps it in the access after its folder is linked to another project.
- **A command it cannot carry out changes nothing:** no argument, `own`, `default` or `all` together with keys, an unknown key, or an archived project that is not in the access already. The reason and the usage show as a toast, and the command goes back into the composer. An archived project already in the session's access stays in it and covers nothing until you restore it.
- **Narrowing releases.** The items the session holds in projects it no longer reaches are released in the same step, and their history says why. The Access row lists them first and asks **Really change the access?**. If the session holds items and Paseo cannot say where it is, nothing changes and the toast says why.
- **It applies to the one session** and takes effect at the agent's next tool call. The agent gets a short message with its access and any items it lost, which waits for a running turn. Whenever a session's effective access reaches beyond its own project (via `/pboard` or the folder default), the session's pill ends in **· all** or in the added keys, such as **· +WEB API**, and how many more there are.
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
| `task_create` | Adds a task, epic or note to the creation default or a named accessible board. |
| `task_update` | Changes the fields passed, including `assign` (`me`, `none` or a session id), `parent`, a note's `produced` links and `project`, which moves the item. Taking a held item needs `takeover`. |
| `task_attach` | Copies a local file to an item. |
| `task_delete` | Deletes an item for good, with its files. |
| `task_projects` | Shows accessible boards, their types, keys, open counts, linked folders and creation default, an archived one marked as out of reach, or says why the session has none. |

**The tools work on the projects in the session's [access](#pboard)** and nothing else, also for the items the session holds. Other projects' items are not listed or found, a key of one is refused with the `/ptask` or `/pboard` command that would let the agent reach it, and so is naming another project; `all` in `task_list` and `task_search` means every project in the access. A related item of another project, such as what a note produced, shows as its key alone. An item moves only between projects in the access, and an agent cannot hand an item to a session whose access lacks its project; it tells you the `/pboard` or `/ptask` command to type in that session instead.

The `project` argument accepts a board key or name. Explicit `current` means the folder’s project board. Without one, the default `task_list` covers the session’s reach. `task_create` uses the accessible creation default when you omit `project`. If no default is available, pass a board explicitly. With no accessible boards, the tools explain how to get access.

**If a session's folder changes project on Paseo's side,** the items it holds outside its access are released at the agent's next tool call, and that answer says so.

**An archived item is read-only for agents too.** They still list, find and read it, but `task_update`, `task_attach` and `task_delete` refuse it and say that you can restore it. Agents have no tool to archive or restore an item.

An archived project is out of the tools' reach until you restore it, also with `all` access. They leave it and its items out of every list and search (`task_projects` still names an archived project explicitly added to a session's override, as out of reach, while archived targets of a project's default access are omitted until restored), and answer its name, or a key of one of its items, by saying that it is archived and that you can restore it. Other active boards linked to the folder stay available.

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
