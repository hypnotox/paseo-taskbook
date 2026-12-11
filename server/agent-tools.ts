import { basename, resolve as resolvePath } from "node:path";
import { type AgentToolContext, type AgentToolResult, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { MAX_ATTACHMENT_BYTES, sizeText } from "../shared/attachments.js";
import { activeProjects, type Project, sameName } from "../shared/projects.js";
import {
  type Actor,
  type Assignee,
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
  projectOfKey,
  STATUSES,
  sourcesOf,
  statusesOf,
  type Task,
  type TaskEvent,
  UNFINISHED_STATUSES,
} from "../shared/tasks.js";
import { noProjectReason, sessionProject } from "./projects.js";
import { ArchivedProjectError, message, type TaskStore, UnknownKeyError } from "./store.js";

const STATUS_HELP =
  `Tasks and epics: ${STATUSES.join(", ")}; set review when your work on a task is finished, done and cancelled are the user's call. ` +
  `Notes: ${NOTE_STATUSES.join(", ")}.`;
/** History lines `task_read` shows. */
const RECENT_EVENTS = 2;
const KEY_HELP =
  "The item key: HL-12 for a task or epic, HL-n3 for a note. The board key is upper-case and case-sensitive (hl-12 is not a key); the note's n may be N.";
const PROJECT_HELP = "A project's key (the HL in HL-12) or its name; \"current\" for your own workspace's project";
const KIND_HELP = "task (work), epic (groups a board's tasks) or note (a quick idea of the user's, to ingest into tasks or epics)";

/*
 * An archived project is out of every tool's reach. The store owns that: its listings leave the
 * project's items out, and resolving a key of one, or changing one, throws `ArchivedProjectError`.
 * Here, only the `project` argument (`findProject`) and `task_projects` add to it.
 */

/** Tasks and epics: what `task_list` shows unless a kind is asked for. */
const WORK_KINDS: readonly Kind[] = ["task", "epic"];

/** `webshop (WEB)`: a project by the two things a `project` argument can name it with. */
const projectText = (project: Pick<Project, "name" | "key">) => `${project.name} (${project.key})`;

/**
 * The project a `project` argument names: by its current or a former key as typed, else by its
 * name without regard to case; null when it names none. Ids and root paths name nothing. Throws
 * `ArchivedProjectError` for an archived project, which no tool can reach.
 */
function findProject(projects: readonly Project[], reference: string): Project | null {
  const wanted = reference.trim();
  const project = projectOfKey(projects, wanted) ?? projects.find((candidate) => sameName(candidate.name, wanted)) ?? null;
  if (project && project.archivedAt !== null) throw new ArchivedProjectError(project, null);
  return project;
}

/** Throws with the projects an agent can name, so it can correct itself. */
function unknownProject(projects: readonly Project[], reference: string): never {
  const nameable = activeProjects(projects);
  const known =
    nameable.length > 0
      ? `Projects: ${nameable.map(projectText).join(", ")}`
      : "There are no projects yet; the user creates them in the Paseo app";
  throw new Error(`No project "${reference}". Name a project by its key or name. ${known}.`);
}

/** The session's own project. Throws with the cause when it has none. */
async function ownProject(context: AgentToolContext, store: TaskStore): Promise<Project> {
  const own = await sessionProject(context.paseo, context.agent, store);
  if (own.kind === "linked") return own.project;
  throw new Error(`${noProjectReason(own, context.agent.cwd)} Name a project instead of "current"; task_projects lists them.`);
}

/** What a `project` argument selects: one project, or everything. */
type Scope = { kind: "project"; project: Project } | { kind: "all" };

/**
 * A key can spell one of the words (`ALL`, from a project named "Alloy"), and a key is upper-case
 * as typed. So the words as written here win, then a project by key or name, and only then the
 * words in another case.
 */
async function scopeOf(reference: string, context: AgentToolContext, store: TaskStore): Promise<Scope> {
  const typed = reference.trim();
  const word = (text: string): Promise<Scope> | Scope | null => {
    if (text === "all") return { kind: "all" };
    if (text === "current") return ownProject(context, store).then((project) => ({ kind: "project", project }));
    return null;
  };
  const exact = word(typed);
  if (exact) return exact;
  const projects = await store.projects();
  const project = findProject(projects, typed);
  if (project) return { kind: "project", project };
  return word(typed.toLowerCase()) ?? unknownProject(projects, reference);
}

const inScope = (task: Task, scope: Scope) => scope.kind === "all" || task.projectId === scope.project.id;

const describeScope = (scope: Scope) => (scope.kind === "all" ? "all projects" : `project ${scope.project.name}`);

/** The one project a create or a move names. */
async function projectOf(reference: string, context: AgentToolContext, store: TaskStore): Promise<Project> {
  const scope = await scopeOf(reference, context, store);
  if (scope.kind === "all") throw new Error('An item belongs to one project, not "all".');
  return scope.project;
}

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

const line = (item: Task) => `${item.key} [${item.status}] ${item.title}`;

/** The relations `task_read` shows: a task's epic, an epic's tasks, a note's produced items, an item's source notes. */
function relations(task: Task, items: readonly Task[]): string[] {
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
  self: string,
  recent: readonly TaskEvent[] = [],
  attachments: readonly string[] = [],
): string {
  return [
    `${task.key}: ${task.title}`,
    `kind: ${task.kind}`,
    `status: ${task.status}`,
    ...(task.archivedAt ? [`archived: ${task.archivedAt} (off the board; a status that is not final brings it back)`] : []),
    `project: ${projectText({ name: task.projectName, key: projectKeyOf(task) })}`,
    ...relations(task, items),
    `assigned to: ${assigneeText(task, self)}`,
    ...(task.formerKeys.length > 0 ? [`former keys: ${task.formerKeys.join(", ")}`] : []),
    `created: ${task.createdAt} · updated: ${task.updatedAt}`,
    ...attachments,
    ...(recent.length > 0 ? ["recent changes:", ...recent.map((event) => `- ${historyLine(event, items, self)}`)] : []),
    "",
    task.description || "(no description)",
  ].join("\n");
}

async function resolved(store: TaskStore, ref: string): Promise<Task> {
  const task = await store.resolve(ref);
  if (!task) throw new UnknownKeyError(ref);
  return task;
}

/** An epic key as a parent id; "none" for no epic. */
async function parentIdOf(store: TaskStore, reference: string): Promise<number | null> {
  if (reference.trim().toLowerCase() === "none") return null;
  return (await resolved(store, reference)).id;
}

/** `me`, `none`, or another session's agent id, as the assignee to store. */
async function assigneeOf(reference: string, context: AgentToolContext): Promise<Assignee | null> {
  const wanted = reference.trim();
  if (wanted.toLowerCase() === "none") return null;
  if (wanted.toLowerCase() === "me") return { agentId: context.agent.id, title: context.agent.title };
  const agent = (await context.paseo.agents.ref(wanted).refresh())?.agent;
  if (!agent) throw new Error(`No Paseo session ${wanted}.`);
  return { agentId: agent.id, title: agent.title ?? null };
}

function listing(tasks: Task[], items: readonly Task[], heading: string, limit: number, self: string): string {
  if (tasks.length === 0) return `Nothing: ${heading}.`;
  const shown = tasks.slice(0, limit);
  const more = tasks.length > shown.length ? `\n… ${tasks.length - shown.length} more; narrow the filter or raise limit.` : "";
  return `${tasks.length} item${tasks.length === 1 ? "" : "s"}: ${heading}\n${shown.map((t) => summary(t, items, self)).join("\n")}${more}`;
}

/** Errors go back to the agent as tool errors instead of failing the call. */
function guarded<Input>(run: (input: Input, context: AgentToolContext) => Promise<string>) {
  return async (input: Input, context: AgentToolContext): Promise<AgentToolResult> => {
    try {
      return { text: await run(input, context) };
    } catch (err) {
      return { text: message(err), isError: true };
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

function filtered(tasks: readonly Task[], scope: Scope, kinds: readonly Kind[], status: readonly ItemStatus[] | null) {
  return tasks.filter((task) => inScope(task, scope) && kinds.includes(task.kind) && (status === null || status.includes(task.status)));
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
        'List items on the user\'s Paseo task board, newest change first. Without arguments: the open tasks and epics (backlog, todo, in_progress) of your own workspace\'s project; notes only with kind "note" (open ones by default). Use project "all" to see every project, mine to see the items assigned to you. Finished items are archived after a while and left out; archived lists those instead.',
      input: z.object({
        project: z
          .string()
          .default("current")
          .describe(`${PROJECT_HELP}; "all" for every project. Default "current"; "all" when mine is set.`),
        kind: z.enum(["task", "epic", "note"]).optional().describe(`Only this kind: ${KIND_HELP}. Default: tasks and epics.`),
        mine: z.boolean().default(false).describe("Only items assigned to you, in every project and unfinished status unless filtered."),
        archived: z
          .boolean()
          .default(false)
          .describe(
            "List archived items instead: done, cancelled, processed or discarded ones taken off the board, in any of those statuses unless filtered.",
          ),
        ...filters,
      }),
      execute: guarded(async (input, context) => {
        const self = context.agent.id;
        const scope = input.mine && input.project === "current" ? ({ kind: "all" } as const) : await scopeOf(input.project, context, store);
        const kinds = input.kind ? [input.kind] : WORK_KINDS;
        if (input.status) checkStatuses(input.status, kinds);
        // Archived items are all in a final status, so the open-work default would find none.
        const status = input.status ?? (input.archived ? null : defaultStatuses(kinds, input.mine));
        const items = await store.list();
        const tasks = filtered(items, scope, kinds, status).filter(
          (task) => (task.archivedAt !== null) === input.archived && (!input.mine || task.assignee?.agentId === self),
        );
        const heading = `${input.archived ? "archived, " : ""}${input.mine ? "assigned to you, " : ""}${kinds.join("/")}, ${describeScope(scope)}, status ${status?.join("/") ?? "any"}`;
        return listing(tasks, items, heading, input.limit, self);
      }),
    }),
    defineAgentTool({
      name: "task_search",
      title: "Search tasks",
      description:
        "Search the user's Paseo task board by text. Every word of the query must occur in an item's key, title or description (case-insensitive). Searches tasks, epics and notes in all projects and statuses unless filtered, archived ones too (marked archived).",
      input: z.object({
        query: z.string().describe("Words to look for."),
        project: z.string().default("all").describe(`${PROJECT_HELP}; "all" for every project. Default "all".`),
        kind: z.enum(["task", "epic", "note"]).optional().describe(`Only this kind: ${KIND_HELP}. Default: all kinds.`),
        ...filters,
      }),
      execute: guarded(async (input, context) => {
        const scope = await scopeOf(input.project, context, store);
        const kinds: readonly Kind[] = input.kind ? [input.kind] : ["task", "epic", "note"];
        if (input.status) checkStatuses(input.status, kinds);
        const items = await store.list();
        const tasks = filtered(items, scope, kinds, input.status ?? null).filter((task) => matchesText(task, input.query));
        return listing(tasks, items, `"${input.query}" in ${describeScope(scope)}`, input.limit, context.agent.id);
      }),
    }),
    defineAgentTool({
      name: "task_read",
      title: "Read task",
      description:
        "Read one task, epic or note from the user's Paseo task board by its key (HL-12, or HL-n3 for a note), with its full description, assignee, epic, an epic's tasks and progress, a note's produced items, and the paths of attached files such as screenshots; archived items too. Use it whenever the user mentions a key.",
      input: z.object({ key: z.string().describe(KEY_HELP) }),
      execute: guarded(async ({ key }, context) => {
        const task = await resolved(store, key);
        const recent = (await store.history(task.id)).slice(0, RECENT_EVENTS);
        return full(task, await store.list(), context.agent.id, recent, attachmentLines(task, store));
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
      execute: guarded(async ({ key, path, name }, context) => {
        const task = await resolved(store, key);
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
        "Add a task, epic or note to the user's Paseo task board. It goes to your own workspace's project unless you name another project. A task can belong to an epic on the same board (parent).",
      input: z.object({
        title: z.string().min(1).describe("One line naming the work or idea."),
        description: z.string().default("").describe("Details, context and acceptance criteria; Markdown."),
        kind: z.enum(["task", "epic", "note"]).default("task").describe(`${KIND_HELP}. Default task.`),
        status: itemStatusSchema.optional().describe(`${STATUS_HELP} Default backlog, or open for a note.`),
        project: z.string().default("current").describe(`${PROJECT_HELP}. Default "current".`),
        parent: z.string().optional().describe("For a task: the key of its epic, on the same board."),
      }),
      execute: guarded(async ({ project, parent, ...input }, context) => {
        const { id: projectId } = await projectOf(project, context, store);
        const parentId = parent === undefined ? null : await parentIdOf(store, parent);
        const task = await store.create({ ...input, projectId, parentId }, actorOf(context));
        return `Created:\n${full(task, await store.list(), context.agent.id)}`;
      }),
    }),
    defineAgentTool({
      name: "task_update",
      title: "Update task",
      description:
        "Change a task, epic or note on the user's Paseo task board. Pass only the fields to change. Work moves backlog → todo → in_progress → review; the user moves it on to done. A note moves from open to processed (pass produced) or discarded. Moving an item to another project gives it a new key, and the old key still finds it; a moved task leaves its epic.",
      input: z.object({
        key: z.string().describe(KEY_HELP),
        title: z.string().min(1).optional(),
        description: z.string().optional().describe("Replaces the whole description."),
        status: itemStatusSchema.optional().describe(STATUS_HELP),
        kind: z.enum(["task", "epic"]).optional().describe("Turns a task into an epic or back; a note stays a note."),
        project: z.string().optional().describe(PROJECT_HELP),
        parent: z.string().optional().describe('For a task: the key of its epic on the same board, or "none" to remove it.'),
        produced: z
          .array(z.string())
          .optional()
          .describe("For a note: keys of the tasks and epics it was processed into; added to the links it has."),
        assign: z
          .string()
          .optional()
          .describe('"me" to take the item, "none" to release it, or another session\'s agent id to hand it over.'),
        takeover: z.boolean().default(false).describe("Needed to assign an item another session holds. Only when the user asks for it."),
      }),
      execute: guarded(async ({ key, project, parent, produced, assign, takeover, ...patch }, context) => {
        const current = await resolved(store, key);
        const projectId = project === undefined ? undefined : (await projectOf(project, context, store)).id;
        const parentId = parent === undefined ? undefined : await parentIdOf(store, parent);
        const links =
          produced === undefined
            ? undefined
            : [...current.produced, ...(await Promise.all(produced.map((ref) => resolved(store, ref)))).map((item) => item.id)];
        // Assign first: an item held elsewhere stays unchanged.
        if (assign !== undefined) await store.assign(current.id, await assigneeOf(assign, context), takeover, actorOf(context));
        const task = await store.update(current.id, { ...patch, projectId, parentId, produced: links }, actorOf(context));
        return `Updated:\n${full(task, await store.list(), context.agent.id)}`;
      }),
    }),
    defineAgentTool({
      name: "task_delete",
      title: "Delete task",
      description:
        "Delete a task, epic or note from the user's Paseo task board for good, with its attached files. Only for items created by mistake or duplicates; set a task cancelled or a note discarded instead when the work or idea was dropped. An epic's tasks stay, without an epic.",
      input: z.object({ key: z.string().describe(KEY_HELP) }),
      execute: guarded(async ({ key }, context) => {
        const task = await resolved(store, key);
        const items = await store.list();
        const children = childrenOf(task, items);
        await store.delete(task.id, actorOf(context));
        const left = children.length > 0 ? `\nIts tasks ${children.map((child) => child.key).join(", ")} now have no epic.` : "";
        return `Deleted ${summary(task, items, context.agent.id)}${left}`;
      }),
    }),
    defineAgentTool({
      name: "task_projects",
      title: "List task projects",
      description:
        "List the projects of the user's Paseo task board, with each one's key, counts of open tasks and open notes, and linked folders. Your own project is marked.",
      input: z.object({}),
      execute: guarded(async (_input, context) => {
        // The session's project first: resolving it brings the folders' paths up to date.
        const own = await sessionProject(context.paseo, context.agent, store);
        const snapshot = await store.snapshot();
        const { tasks } = snapshot;
        const projects = activeProjects(snapshot.projects);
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
          return `${projectText(project)}: ${count(project)}; ${folders(project)}${mark}`;
        });
        if (lines.length === 0) lines.push("There are no projects yet; the user creates them in the Paseo app.");
        if (own.kind !== "linked") lines.push(noProjectReason(own, context.agent.cwd));
        return lines.join("\n");
      }),
    }),
  ];
}
