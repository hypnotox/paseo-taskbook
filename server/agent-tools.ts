import { basename, resolve as resolvePath } from "node:path";
import { type AgentToolContext, type AgentToolResult, defineAgentTool } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import { z } from "zod";
import { MAX_ATTACHMENT_BYTES, sizeText } from "../shared/attachments.js";
import { type Project, projectText, reachableDefault } from "../shared/projects.js";
import {
  type Actor,
  actorLabel,
  childrenOf,
  describeEvent,
  type ItemStatus,
  itemStatusSchema,
  type Kind,
  keyLookup,
  matchesText,
  NOTE_STATUSES,
  OPEN_NOTE_STATUSES,
  OPEN_STATUSES,
  projectKeyOf,
  STATUSES,
  sourcesOf,
  statusesOf,
  type Task,
  type TaskEvent,
  UNFINISHED_STATUSES,
} from "../shared/tasks.js";
import {
  type Access,
  accessible,
  accessOf,
  archivedAdded,
  assigneeFor,
  checkHolderReaches,
  describeScope,
  itemOf,
  othersHidden,
  releaseLost,
  type Scope,
  scopeOf,
  selects,
  shownProjects,
  strandedAnswer,
  targetOf,
} from "./access.js";
import { noProjectReason } from "./projects.js";
import type { TaskStore } from "./store.js";

const STATUS_HELP =
  `Tasks and epics: ${STATUSES.join(", ")}; set review when your work on a task is finished, done and cancelled are the user's call. ` +
  `Notes: ${NOTE_STATUSES.join(", ")}.`;
/** History lines `task_read` shows. */
const RECENT_EVENTS = 2;
const KEY_HELP =
  "The item key: HL-12 for a task or epic, HL-n3 for a note. The board key is upper-case and case-sensitive (hl-12 is not a key); the note's n may be N.";
const PROJECT_HELP =
  '"current" for this folder\'s project board. Use a board key (HL in HL-12) or name for any accessible project or meta board. See task_projects';
const SCOPE_HELP = `${PROJECT_HELP}. Use "all" for every accessible board. Without a project board, "current" also lists all accessible boards.`;
const KIND_HELP = "task (work), epic (groups tasks) or note (a quick idea of the user's, to ingest into tasks or epics)";
const PARENT_HELP = "For a task, an epic key on the same board or on a meta board associated with the task's project folder.";

/*
 * Which items and projects a call may work on is decided in `access.ts`. Every tool gets the
 * calling session's `Access` from `guarded`. It turns a key into an item only with `itemOf`, a
 * `project` argument into a scope or a target only with `scopeOf` and `targetOf`, and lists items
 * only through `filtered`; what it shows of a related item goes through `relations`. A new tool
 * must do the same, and must not hand out an item it got from the store directly.
 */

/** Tasks and epics: what `task_list` shows unless a kind is asked for. */
const WORK_KINDS: readonly Kind[] = ["task", "epic"];

function assigneeText(task: Task, self: string): string {
  if (!task.assignee) return "nobody";
  if (task.assignee.agentId === self) return "you";
  return `${task.assignee.title ?? "untitled session"} (${task.assignee.agentId})`;
}

const progressText = (epic: Task) => `${epic.progress?.done ?? 0}/${epic.progress?.total ?? 0} done`;

/** The day an archived item was archived, `2026-12-23`. */
const archivedDay = (task: Task) => task.archivedAt?.slice(0, 10) ?? "";

/**
 * `HL-12 [todo] Title · epic HL-1 · project: webshop`, with `(epic 3/7)` or `(note)` after the
 * status and `archived 2026-12-23` for an archived item.
 */
function summary(task: Task, items: readonly Task[], self: string): string {
  const kind = task.kind === "epic" ? ` (epic ${progressText(task)})` : task.kind === "note" ? " (note)" : "";
  const parts = [`${task.key} [${task.status}]${kind} ${task.title}`];
  const epic = items.find((item) => item.id === task.parentId);
  if (epic) parts.push(`epic ${epic.key}`);
  parts.push(`project: ${task.projectName}`);
  if (task.produced.length > 0) parts.push(`produced: ${task.produced.map(keyLookup(items)).filter(Boolean).join(", ")}`);
  if (task.assignee) parts.push(`assigned: ${assigneeText(task, self)}`);
  const files = task.attachments.length;
  if (files > 0) parts.push(`${files} attachment${files === 1 ? "" : "s"}`);
  if (task.archivedAt) parts.push(`archived ${archivedDay(task)}`);
  return parts.join(" · ");
}

/** The calling agent, as the author of its changes. */
const actorOf = (context: AgentToolContext): Actor => ({ kind: "agent", agentId: context.agent.id, title: context.agent.title });

function historyLine(event: TaskEvent, items: readonly Task[], self: string): string {
  const who = event.actor.kind === "agent" && event.actor.agentId === self ? "you" : actorLabel(event.actor);
  return `${event.at.slice(0, 16).replace("T", " ")} UTC, ${who}: ${describeEvent(event, keyLookup(items))}`;
}

/**
 * The relations `task_read` shows: a task's epic, an epic's tasks, a note's produced items, an
 * item's source notes. A related item outside the session's reach shows its key only.
 */
function relations(task: Task, items: readonly Task[], access: Access): string[] {
  const line = (item: Task) => (accessible(access, item) ? `${item.key} [${item.status}] ${item.title}` : item.key);
  const lines: string[] = [];
  const epic = items.find((item) => item.id === task.parentId);
  if (epic) lines.push(`epic: ${line(epic)}`);
  if (task.kind === "epic") {
    const children = childrenOf(task, items);
    lines.push(`progress: ${progressText(task)} (cancelled tasks not counted)`);
    lines.push(children.length > 0 ? "tasks:" : "tasks: none yet", ...children.map((child) => `- ${line(child)}`));
  }
  if (task.kind === "note") {
    const produced = items.filter((item) => task.produced.includes(item.id));
    lines.push(produced.length > 0 ? "produced:" : "produced: nothing yet", ...produced.map((item) => `- ${line(item)}`));
  }
  const sources = sourcesOf(task, items);
  if (sources.length > 0) lines.push(`from notes: ${sources.map((note) => note.key).join(", ")}`);
  return lines;
}

/** An item's attachments with their absolute paths, which the agent may read without asking. */
function attachmentLines(task: Task, store: TaskStore): string[] {
  if (task.attachments.length === 0) return [];
  return [
    "attachments (read them with your file tools):",
    ...task.attachments.map(
      (attachment) =>
        `- ${attachment.name} (${attachment.mime}, ${sizeText(attachment.size)}): ${store.attachmentPath(task.id, attachment)}`,
    ),
  ];
}

function full(
  task: Task,
  items: readonly Task[],
  access: Access,
  recent: readonly TaskEvent[] = [],
  attachments: readonly string[] = [],
): string {
  const self = access.agentId;
  return [
    `${task.key}: ${task.title}`,
    `kind: ${task.kind}`,
    `status: ${task.status}`,
    ...(task.archivedAt ? [`archived: ${task.archivedAt} (off the board and read-only; the user can restore it in the Paseo app)`] : []),
    `project: ${projectText({ name: task.projectName, key: projectKeyOf(task) })}`,
    ...relations(task, items, access),
    `assigned to: ${assigneeText(task, self)}`,
    ...(task.formerKeys.length > 0 ? [`former keys: ${task.formerKeys.join(", ")}`] : []),
    `created: ${task.createdAt} · updated: ${task.updatedAt}`,
    ...attachments,
    ...(recent.length > 0 ? ["recent changes:", ...recent.map((event) => `- ${historyLine(event, items, self)}`)] : []),
    "",
    task.description || "(no description)",
  ].join("\n");
}

/** An epic key as a parent id; "none" for no epic. */
async function parentIdOf(access: Access, store: TaskStore, reference: string): Promise<number | null> {
  if (reference.trim().toLowerCase() === "none") return null;
  return (await itemOf(access, store, reference)).id;
}

function listing(tasks: Task[], items: readonly Task[], heading: string, limit: number, self: string): string {
  if (tasks.length === 0) return `Nothing: ${heading}.`;
  const shown = tasks.slice(0, limit);
  const more = tasks.length > shown.length ? `\n… ${tasks.length - shown.length} more; narrow the filter or raise limit.` : "";
  return `${tasks.length} item${tasks.length === 1 ? "" : "s"}: ${heading}\n${shown.map((t) => summary(t, items, self)).join("\n")}${more}`;
}

/** What the backstop adds to an answer: the items it released before the tool ran. */
function withReleased(text: string, released: readonly Task[]): string {
  if (released.length === 0) return text;
  const keys = released.map((task) => task.key).join(", ");
  const lost =
    released.length === 1
      ? `its project is outside its access now: ${keys}. Stop working on it unless the user hands it back.`
      : `their projects are outside its access now: ${keys}. Stop working on them unless the user hands them back.`;
  return `${text}\n\nReleased from this session because ${lost}`;
}

/**
 * Runs a tool with the calling session's reach, decided once for the call, after the backstop has
 * released what the session holds outside it. Errors go back to the agent as tool errors instead of
 * failing the call.
 */
function guarded<Input>(store: TaskStore, run: (input: Input, access: Access, context: AgentToolContext) => Promise<string>) {
  return async (input: Input, context: AgentToolContext): Promise<AgentToolResult> => {
    let released: Task[] = [];
    try {
      const access = await accessOf(context, store);
      released = await releaseLost(access, store);
      return { text: withReleased(await run(input, access, context), released) };
    } catch (err) {
      return { text: withReleased(errorMessage(err), released), isError: true };
    }
  };
}

const filters = {
  status: z.array(itemStatusSchema).optional().describe(`Only these statuses. ${STATUS_HELP}`),
  limit: z.number().int().positive().max(500).default(50).describe("Most items to show; default 50."),
};

/** Throws when a status filter names statuses none of the listed kinds can have, so a typo does not read as "nothing". */
function checkStatuses(status: readonly ItemStatus[], kinds: readonly Kind[]): void {
  const possible = new Set(kinds.flatMap((kind) => statusesOf(kind)));
  const wrong = status.filter((s) => !possible.has(s));
  if (wrong.length > 0) throw new Error(`${kinds.join(" and ")} items never have status ${wrong.join(", ")}. ${STATUS_HELP}`);
}

/** The items a listing shows: those the session can reach in the scope, of these kinds and statuses. */
function filtered(tasks: readonly Task[], access: Access, scope: Scope, kinds: readonly Kind[], status: readonly ItemStatus[] | null) {
  return tasks.filter(
    (task) => selects(access, scope, task) && kinds.includes(task.kind) && (status === null || status.includes(task.status)),
  );
}

/** The default statuses of a listing: open work (unfinished when `mine`), and open notes. */
function defaultStatuses(kinds: readonly Kind[], mine: boolean): ItemStatus[] {
  const work = mine ? UNFINISHED_STATUSES : OPEN_STATUSES;
  return [...(kinds.some((kind) => kind !== "note") ? work : []), ...(kinds.includes("note") ? OPEN_NOTE_STATUSES : [])];
}

export function taskTools(store: TaskStore) {
  return [
    defineAgentTool({
      name: "task_list",
      title: "List tasks",
      description:
        'List open tasks and epics (backlog, todo, in_progress) on the folder’s project board, newest change first. Set project to "all" to include other accessible boards. Use kind "note" for notes, mine for work assigned to you and archived for archived items.',
      input: z.object({
        project: z.string().default("current").describe(`${SCOPE_HELP} Defaults to "current", or "all" with mine.`),
        kind: z.enum(["task", "epic", "note"]).optional().describe(`Only this kind: ${KIND_HELP}. Default: tasks and epics.`),
        mine: z
          .boolean()
          .default(false)
          .describe("Only items assigned to you, in every project you reach and unfinished status unless filtered."),
        archived: z
          .boolean()
          .default(false)
          .describe(
            "List archived items instead: the ones taken off the board, finished or archived by the user, in any status unless filtered.",
          ),
        ...filters,
      }),
      execute: guarded(store, async (input, access) => {
        const self = access.agentId;
        // A session holds items only in projects it reaches, so `mine` looks in all of them.
        const scope = scopeOf(access, input.mine && input.project === "current" ? undefined : input.project);
        const kinds = input.kind ? [input.kind] : WORK_KINDS;
        if (input.status) checkStatuses(input.status, kinds);
        // An archived item can be in any status, mostly a final one, so the open-work default would hide most.
        const status = input.status ?? (input.archived ? null : defaultStatuses(kinds, input.mine));
        const items = await store.list();
        const tasks = filtered(items, access, scope, kinds, status).filter(
          (task) => (task.archivedAt !== null) === input.archived && (!input.mine || task.assignee?.agentId === self),
        );
        const heading = `${input.archived ? "archived, " : ""}${input.mine ? "assigned to you, " : ""}${kinds.join("/")}, ${describeScope(access, scope)}, status ${status?.join("/") ?? "any"}`;
        return listing(tasks, items, heading, input.limit, self);
      }),
    }),
    defineAgentTool({
      name: "task_search",
      title: "Search tasks",
      description:
        "Search the user's Paseo task board by text. Every word of the query must occur in an item's key, title or description (case-insensitive). Searches tasks, epics and notes in every status unless filtered, archived ones too (marked archived), in every project this session can reach.",
      input: z.object({
        query: z.string().describe("Words to look for."),
        project: z.string().optional().describe(`${SCOPE_HELP} Defaults to "all".`),
        kind: z.enum(["task", "epic", "note"]).optional().describe(`Only this kind: ${KIND_HELP}. Default: all kinds.`),
        ...filters,
      }),
      execute: guarded(store, async (input, access) => {
        const scope = scopeOf(access, input.project);
        const kinds: readonly Kind[] = input.kind ? [input.kind] : ["task", "epic", "note"];
        if (input.status) checkStatuses(input.status, kinds);
        const items = await store.list();
        const tasks = filtered(items, access, scope, kinds, input.status ?? null).filter((task) => matchesText(task, input.query));
        return listing(tasks, items, `"${input.query}" in ${describeScope(access, scope)}`, input.limit, access.agentId);
      }),
    }),
    defineAgentTool({
      name: "task_read",
      title: "Read task",
      description:
        "Read one task, epic or note from the user's Paseo task board by its key (HL-12, or HL-n3 for a note), with its full description, assignee, epic, an epic's tasks and progress, a note's produced items, and the paths of attached files such as screenshots; archived items too. Use it whenever the user mentions a key.",
      input: z.object({ key: z.string().describe(KEY_HELP) }),
      execute: guarded(store, async ({ key }, access) => {
        const task = await itemOf(access, store, key);
        const recent = (await store.history(task.id)).slice(0, RECENT_EVENTS);
        return full(task, await store.list(), access, recent, attachmentLines(task, store));
      }),
    }),
    defineAgentTool({
      name: "task_attach",
      title: "Attach file to task",
      description: `Attach a local file, such as a screenshot you took, to a task, epic or note on the user's Paseo task board. The file is copied; the original stays. At most ${sizeText(MAX_ATTACHMENT_BYTES)}.`,
      input: z.object({
        key: z.string().describe(KEY_HELP),
        path: z.string().min(1).describe("The file to attach; a relative path is taken from your cwd."),
        name: z.string().min(1).max(255).optional().describe("The name to show; default the file's own name."),
      }),
      execute: guarded(store, async ({ key, path, name }, access, context) => {
        const task = await itemOf(access, store, key);
        const source = resolvePath(context.agent.cwd, path);
        const attachment = await store.attachFile(task.id, source, name ?? basename(source), actorOf(context));
        const stored = store.attachmentPath(task.id, attachment);
        return `Attached ${attachment.name} (${sizeText(attachment.size)}) to ${task.key}, stored at ${stored}`;
      }),
    }),
    defineAgentTool({
      name: "task_create",
      title: "Create task",
      description:
        "Add a task, epic or note to a board. Omit project to use the folder's creation default. If none is accessible, choose a board from task_projects.",
      input: z.object({
        title: z.string().min(1).describe("One line naming the work or idea."),
        description: z.string().default("").describe("Details, context and acceptance criteria; Markdown."),
        kind: z.enum(["task", "epic", "note"]).default("task").describe(`${KIND_HELP}. Default task.`),
        status: itemStatusSchema.optional().describe(`${STATUS_HELP} Default backlog, or open for a note.`),
        project: z.string().optional().describe(`${PROJECT_HELP}. Omit for the creation default.`),
        parent: z.string().optional().describe(PARENT_HELP),
      }),
      execute: guarded(store, async ({ project, parent, ...input }, access, context) => {
        const { id: projectId } = targetOf(access, project);
        const parentId = parent === undefined ? null : await parentIdOf(access, store, parent);
        const task = await store.create({ ...input, projectId, parentId }, actorOf(context));
        return `Created:\n${full(task, await store.list(), access)}`;
      }),
    }),
    defineAgentTool({
      name: "task_update",
      title: "Update task",
      description:
        "Change a task, epic or note. Pass only the fields to change. Work moves backlog → todo → in_progress → review. The user moves it on to done. A note moves from open to processed (pass produced) or discarded. Moving to another board gives an item a new key. The old key still finds it. Moves detach tasks from incompatible epics and require access to any tasks detached.",
      input: z.object({
        key: z.string().describe(KEY_HELP),
        title: z.string().min(1).optional(),
        description: z.string().optional().describe("Replaces the whole description."),
        status: itemStatusSchema.optional().describe(STATUS_HELP),
        kind: z.enum(["task", "epic"]).optional().describe("Turns a task into an epic or back; a note stays a note."),
        project: z.string().optional().describe(`Moves the item to this project. ${PROJECT_HELP}.`),
        parent: z.string().optional().describe(`${PARENT_HELP} Use "none" to remove it.`),
        produced: z
          .array(z.string())
          .optional()
          .describe("For a note: keys of the tasks and epics it was processed into; added to the links it has."),
        assign: z
          .string()
          .optional()
          .describe(
            '"me" to take the item, "none" to release it, or another session\'s agent id to hand it over to a session that reaches its project.',
          ),
        takeover: z.boolean().default(false).describe("Needed to assign an item another session holds. Only when the user asks for it."),
      }),
      execute: guarded(store, async ({ key, project, parent, produced, assign, takeover, ...patch }, access, context) => {
        const current = await itemOf(access, store, key);
        const target = project === undefined ? undefined : targetOf(access, project);
        const parentId = parent === undefined ? undefined : await parentIdOf(access, store, parent);
        const addProduced =
          produced === undefined
            ? undefined
            : (await Promise.all(produced.map((ref) => itemOf(access, store, ref)))).map((item) => item.id);
        // Whoever holds the item when the call is done must reach the project it is in then.
        const assignee = assign === undefined ? undefined : await assigneeFor(access, store, context, assign, current, target);
        if (assign === undefined && target) await checkHolderReaches(access, store, context.paseo, current, target);
        const task = await store.update(current.id, { ...patch, projectId: target?.id, parentId }, actorOf(context), {
          canDetach: (child) => accessible(access, child),
          addProduced,
          assignment: assignee === undefined ? undefined : { assignee, takeover },
        });
        return `Updated:\n${full(task, await store.list(), access)}`;
      }),
    }),
    defineAgentTool({
      name: "task_delete",
      title: "Delete task",
      description:
        "Permanently delete an item and its attached files. Only for mistakes or duplicates. For dropped work or ideas, set a task cancelled or a note discarded. Deleting an epic requires access to all its tasks and leaves them without an epic.",
      input: z.object({ key: z.string().describe(KEY_HELP) }),
      execute: guarded(store, async ({ key }, access, context) => {
        const task = await itemOf(access, store, key);
        const items = await store.list();
        const children = childrenOf(task, items);
        await store.delete(task.id, actorOf(context), (child) => accessible(access, child));
        const left = children.length > 0 ? `\nIts tasks ${children.map((child) => child.key).join(", ")} now have no epic.` : "";
        return `Deleted ${summary(task, items, access.agentId)}${left}`;
      }),
    }),
    defineAgentTool({
      name: "task_projects",
      title: "List task boards",
      description:
        "List accessible project boards (one folder) and meta boards (shared across zero or more folders), their keys, folders and open counts. Marks the folder's project board and the default for task_create. Sharing a meta board does not grant access to the other project boards.",
      input: z.object({}),
      execute: guarded(store, async (_input, access) => {
        // The tool reports the session's state, so the answer every other tool refuses with is its result here.
        const stranded = strandedAnswer(access);
        if (stranded !== null) return stranded;
        const { own } = access;
        // Read after the session's project was resolved, which brought the folders' paths up to date.
        const snapshot = await store.snapshot();
        const { tasks } = snapshot;
        const projects = shownProjects(access);
        const preferred = reachableDefault(access.session, own, access.projects);
        const count = (project: Project) => {
          const here = tasks.filter((task) => task.projectId === project.id);
          const open = here.filter((task) => task.kind === "task" && OPEN_STATUSES.includes(task.status)).length;
          const notes = here.filter((task) => task.kind === "note" && OPEN_NOTE_STATUSES.includes(task.status)).length;
          return `${open} open task${open === 1 ? "" : "s"}, ${notes} open note${notes === 1 ? "" : "s"}`;
        };
        const folders = (project: Project) =>
          project.links.length > 0
            ? `folders: ${project.links.map((link) => link.rootPath ?? "a folder Paseo does not list").join(", ")}`
            : "no linked folder";
        const lines = projects.map((project) => {
          const mark = own.kind === "linked" && own.project.id === project.id ? " ← your project" : "";
          const creation = preferred?.id === project.id ? " · creation default" : "";
          return `${projectText(project)}: ${project.kind} board, ${count(project)}; ${folders(project)}${mark}${creation}`;
        });
        for (const project of archivedAdded(access))
          lines.push(`${projectText(project)}: in this session's access, archived, out of reach until the user restores it`);
        if (!access.session.all) lines.push(othersHidden(access));
        if (lines.length === 0) lines.push("There are no projects yet; the user creates them in the Paseo app.");
        if (projects.length > 0 && !preferred) lines.push("No accessible creation default. Pass a board key as project to task_create.");
        if (own.kind !== "linked") lines.push(noProjectReason(own, access.cwd));
        return lines.join("\n");
      }),
    }),
  ];
}
