import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { assignRefusal, predecessorOf, settledAccess } from "./server/access.js";
import { taskTools } from "./server/agent-tools.js";
import { ARCHIVE_CHECK_MS } from "./server/archive.js";
import { Uploads } from "./server/attachments.js";
import { attachmentReadApproval, ownToolApproval } from "./server/permissions.js";
import { holderPlace, paseoProjects, sessionProject } from "./server/projects.js";
import {
  accessByKey,
  changeAccess,
  linkChangeText,
  moveText,
  placesForUpdate,
  placesOfHolders,
  previewRelease,
  releasedItems,
  tellReleased,
} from "./server/releases.js";
import {
  ArchivedItemError,
  ArchivedProjectError,
  HeldError,
  type HolderPlaces,
  message,
  type Releasing,
  TaskStore,
  UnknownKeyError,
} from "./server/store.js";
import { attachSearchRpc, searchAttachments } from "./shared/attach.js";
import {
  readAttachmentRpc,
  removeAttachmentRpc,
  thumbnailRpc,
  uploadAbortRpc,
  uploadBeginRpc,
  uploadChunkRpc,
  uploadFinishRpc,
} from "./shared/attachments.js";
import type { Project, ProjectResolution, SessionAccess } from "./shared/projects.js";
import { DEFAULT_SETTINGS, taskbookSettings } from "./shared/settings.js";
import {
  archivedTasksRpc,
  archiveProjectRpc,
  archiveTaskRpc,
  assignTaskRpc,
  claimTaskRpc,
  createProjectRpc,
  createTaskRpc,
  deleteTaskRpc,
  draftClearRpc,
  draftGetRpc,
  draftPutRpc,
  getTaskRpc,
  linkProjectRpc,
  type ProjectChange,
  paseoProjectsRpc,
  previewReleaseRpc,
  relatedTasksRpc,
  renameProjectRpc,
  resolveTaskRpc,
  restoreProjectRpc,
  restoreTaskRpc,
  setAccessRpc,
  setProjectKeyRpc,
  taskHistoryRpc,
  USER,
  unlinkProjectRpc,
  updateTaskRpc,
  watchTasks,
} from "./shared/tasks.js";

const DATA_HOME = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
const DATA_DIR = join(DATA_HOME, "paseo-taskbook");
const FILES = {
  database: join(DATA_DIR, "taskbook.db"),
  backups: join(DATA_DIR, "backups"),
  attachments: join(DATA_DIR, "attachments"),
};

const report = (err: unknown) => console.error("taskbook:", message(err));

/**
 * The lines every session gets, so a bare `HL-12` or `HL-n3` from the user leads to the board. The
 * block is written when the session opens and a link can follow later, so a session without a
 * project is pointed at `task_projects` for the state at the time.
 */
function guidance(own: ProjectResolution, access: SessionAccess, projects: readonly Project[]): string {
  const where =
    own.kind === "linked"
      ? `This session's project is ${own.project.name}, key ${own.project.key}.`
      : "This session's folder has no task project now; task_projects reports the current state.";
  // The access outlives a reopen and a handoff, and the notice that announced it may be out of context by then.
  return [
    `The user keeps a task board in Paseo with tasks, epics and notes. Keys look like HL-12 for a task or epic and HL-n3 for a note (board key in capitals, then the number; the n marks a note). ${where}`,
    `When the user mentions a key, read it with task_read. ${reachOf(access, projects)}: they list, search, create and update items; task_list leaves notes out unless asked for kind note. A task can belong to an epic on its board (parent); an epic's progress counts its done tasks. task_read lists an item's attached files (such as screenshots) with paths you can read; task_attach adds a local file to an item. Finished items are archived after a while: task_read and task_search still find them, task_list shows them with archived.`,
    "The user sets which projects this session reaches by typing `/pboard KEY…` (its own project plus those), `/pboard all` (every project) or `/pboard own` (its own project only); you cannot run these commands, and no tool does the same. A user message that consists of a `/pboard` command means the app could not run it (it cannot for a session's first message): ask the user to send it again.",
    "Work on a task assigned to you: keep it current; when finished, set it to review (the user sets done). Do not take over an item another session holds unless the user says so.",
    "Notes are ideas the user wrote down quickly. To ingest one, process it to the end: discuss it with the user as far as needed, create the tasks or epics it calls for with task_create, then set the note to processed with task_update, passing their keys in produced; or set it discarded once the user agrees nothing should come of it.",
    'A user message that starts with `/ptask KEY` (optionally `--take` and instructions) hands you that item: take it with task_update (assign "me", and for a task or epic status in_progress; takeover only with --take), read it with task_read, then run it (a task or epic: orient yourself, ask if anything is unclear, otherwise start) or ingest it (a note). The app usually does the taking and sends the ticket itself; it cannot for a session\'s first message.',
    'A ticket the user attached to a message (text starting "The user attached … from their Paseo task board") hands you that item the same way as /ptask: follow its steps, taking it yourself. What the user writes in the message comes first.',
  ].join("\n");
}

/** What the session's tools reach, as its guidance names it: every project, its own plus the added ones by key, or its own only. */
function reachOf(access: SessionAccess, projects: readonly Project[]): string {
  if (access.all) return "The user has widened this session with /pboard all, so the task_* tools work in every project";
  const keys = access.added.flatMap((id) => projects.find((project) => project.id === id)?.key ?? []);
  if (keys.length === 0) return "The task_* tools work in this session's project only";
  return `The user has added ${keys.join(", ")} to this session with /pboard, so the task_* tools work in this session's project and in ${keys.length === 1 ? "that one" : "those"}`;
}

export default function contribute(server: PluginServerContext) {
  const store = new TaskStore(FILES, report);
  store.start();
  const tools = taskTools(store);
  const toolNames = tools.map((tool) => tool.name);

  // Requests from the apps are the user's changes.
  server.handle(createTaskRpc, (input) => store.create(input, USER));
  // A move of a held item out of its holder's access releases it, and its agent is told.
  server.handle(updateTaskRpc, async ({ id, patch }, { paseo }) => {
    const places = await placesForUpdate(store, paseo, id, patch);
    if (places === null) return { task: await store.update(id, patch, USER), released: [], untold: [] };
    const { result, released } = await store.updateReleasing(id, patch, USER, { places, actor: USER });
    const untold = await tellReleased(paseo, released, places, () => moveText(result));
    return { task: result, released: releasedItems(released), untold };
  });
  server.handle(deleteTaskRpc, async ({ id }) => ({ deleted: await store.delete(id, USER) }));
  // The receiving session must reach the item's project, whoever assigns it; `/ptask` widens instead.
  server.handle(assignTaskRpc, async ({ id, assignee, takeover }, { paseo }) => {
    const task = assignee ? await store.get(id) : null;
    const refusal = task && assignee ? await assignRefusal(store, paseo, assignee.agentId, task) : null;
    if (refusal !== null) throw new Error(refusal);
    return store.assign(id, assignee, takeover, USER);
  });
  // A new link gets its folder's name and root path now; without Paseo's list, at the next read.
  const withFolderNames = async (linked: Project, paseo: PluginHandlerContext["paseo"]): Promise<Project> => {
    await paseoProjects(paseo, store).catch(report);
    return (await store.projects()).find((project) => project.id === linked.id) ?? linked;
  };
  /**
   * A change to a folder's link, made with every holder's place: the project as Paseo's list names
   * its folders, what it released, and the sessions whose agents could not be told.
   */
  const linkChange = async (
    paseo: PluginHandlerContext["paseo"],
    write: (places: HolderPlaces) => Promise<Releasing<Project>>,
  ): Promise<ProjectChange> => {
    const places = await placesOfHolders(store, paseo);
    const { result, released } = await write(places);
    const project = await withFolderNames(result, paseo);
    const untold = await tellReleased(paseo, released, places, linkChangeText(await store.projects(), places));
    return { project, released: releasedItems(released), untold };
  };
  // Projects are the user's alone to manage: agents have no tool for these.
  server.handle(createProjectRpc, async (input, { paseo }) => {
    if (input.paseoProjectId === undefined) return { project: await store.createProject(input), released: [], untold: [] };
    return linkChange(paseo, (places) => store.createProjectReleasing(input, { places, actor: USER }));
  });
  server.handle(renameProjectRpc, ({ id, name }) => store.renameProject(id, name));
  server.handle(setProjectKeyRpc, ({ id, key }) => store.setProjectKey(id, key));
  server.handle(linkProjectRpc, ({ id, paseoProjectId }, { paseo }) =>
    linkChange(paseo, (places) => store.linkProjectReleasing(id, paseoProjectId, { places, actor: USER })),
  );
  server.handle(unlinkProjectRpc, ({ paseoProjectId }, { paseo }) =>
    linkChange(paseo, (places) => store.unlinkProjectReleasing(paseoProjectId, { places, actor: USER })),
  );
  server.handle(archiveProjectRpc, ({ id }) => store.archiveProject(id, USER));
  server.handle(restoreProjectRpc, ({ id }) => store.restoreProject(id));
  // `/pboard` and the Access row: only the user sets a session's access; agents have no tool for it.
  server.handle(setAccessRpc, async ({ agentId, access }, { paseo }) => {
    const changed = await changeAccess(store, paseo, agentId, access, false);
    if (!changed.ok) return changed;
    return { ok: true as const, access: accessByKey(changed.access, changed.projects), released: changed.released.map((task) => task.key) };
  });
  // What a change would release, for its confirmation: the change itself, rolled back.
  server.handle(previewReleaseRpc, async (change, { paseo }) => {
    if (change.kind === "access") {
      const changed = await changeAccess(store, paseo, change.agentId, change.access, true);
      return changed.ok ? { ok: true as const, released: releasedItems(changed.released) } : changed;
    }
    return { ok: true as const, released: releasedItems(await previewRelease(store, paseo, change)) };
  });
  server.handle(taskHistoryRpc, async ({ id }) => ({ events: await store.history(id) }));
  // Archive and Restore are the user's alone: agents have no tool for either.
  server.handle(archiveTaskRpc, ({ id }) => store.archiveItem(id, USER));
  server.handle(restoreTaskRpc, ({ id }) => store.restore(id, USER));
  server.handle(draftGetRpc, async ({ scope }) => ({ draft: await store.draft(scope) }));
  server.handle(draftPutRpc, async ({ scope, fields, baseUpdatedAt }) => {
    await store.saveDraft(scope, fields, baseUpdatedAt);
    return {};
  });
  server.handle(draftClearRpc, async ({ scope }) => {
    await store.clearDraft(scope);
    return {};
  });
  server.handle(paseoProjectsRpc, async (_input, { paseo }) => ({ projects: await paseoProjects(paseo, store) }));
  server.handle(archivedTasksRpc, (input) => store.archived(input));
  server.handle(relatedTasksRpc, async ({ id }) => ({ items: await store.related(id) }));
  server.handle(getTaskRpc, async ({ id }) => ({ task: await store.get(id) }));
  server.handle(resolveTaskRpc, async ({ ref }) => ({ task: await store.resolve(ref) }));
  server.handle(attachSearchRpc, async ({ query }) => searchAttachments(await store.snapshot(), query));

  // Finished items leave the board after the days set in Settings → Plugins → Taskbook: checked
  // when the plugin starts, hourly, and when the setting changes.
  const settings = server.registerSettings(taskbookSettings);
  const archiveDays = async () => {
    const state = await settings.read();
    if (state.status === "ready") return state.values.archiveAfterDays;
    report(new Error(`the settings are invalid (${state.error}); archiving after ${DEFAULT_SETTINGS.archiveAfterDays} days`));
    return DEFAULT_SETTINGS.archiveAfterDays;
  };
  const archiveDue = async () => {
    try {
      await store.archive(new Date(), await archiveDays());
    } catch (err) {
      report(err);
    }
  };
  void archiveDue();
  const archiveTimer = setInterval(() => void archiveDue(), ARCHIVE_CHECK_MS);
  archiveTimer.unref?.();
  const removeSettings = settings.subscribe(() => archiveDue());

  // Uploads from the editor's frame: begin, chunks in order, finish; abort when the page gives up.
  const uploads = new Uploads(FILES.attachments);
  try {
    uploads.clearLeftovers();
  } catch (err) {
    report(err);
  }
  server.handle(uploadBeginRpc, async (input) => {
    if (!(await store.get(input.taskId))) throw new Error("This item was deleted.");
    return { uploadId: await uploads.begin(input) };
  });
  server.handle(uploadChunkRpc, async ({ uploadId, seq, data }) => ({ received: await uploads.chunk(uploadId, seq, data) }));
  server.handle(uploadFinishRpc, async ({ uploadId, thumbnail }) => {
    const { taskId, staged } = await uploads.finish(uploadId);
    return store.attach(taskId, staged, thumbnail, USER);
  });
  server.handle(uploadAbortRpc, async ({ uploadId }) => {
    await uploads.abort(uploadId);
    return {};
  });
  server.handle(removeAttachmentRpc, async ({ taskId, attachmentId }) => {
    await store.detach(taskId, attachmentId, USER);
    return {};
  });
  server.handle(thumbnailRpc, async ({ attachmentId }) => ({ url: await store.thumbnail(attachmentId) }));
  server.handle(readAttachmentRpc, ({ attachmentId, offset }) => store.imageChunk(attachmentId, offset));
  server.handle(claimTaskRpc, async ({ ref, assignee, takeover }, { paseo }) => {
    // Where the session is tells whether the item is outside its access. A failed Paseo call does
    // not stop /ptask: the claim then adds the item's project unless the access has it.
    const place = await holderPlace(paseo, assignee.agentId).catch((err: unknown) => {
      report(err);
      return null;
    });
    try {
      const { task, added } = await store.claim(ref, assignee, takeover, USER, place);
      return { ok: true as const, task, added: added && { name: added.name, key: added.key } };
    } catch (err) {
      if (err instanceof UnknownKeyError) return { ok: false as const, reason: "unknown" as const, message: err.message };
      if (err instanceof HeldError) {
        const holder = err.task.assignee?.title ?? "another session";
        return {
          ok: false as const,
          reason: "held" as const,
          message: `${err.task.key} is assigned to “${holder}”. To take it over, run /ptask ${err.task.key} --take`,
        };
      }
      if (err instanceof ArchivedProjectError) {
        return {
          ok: false as const,
          reason: "archived" as const,
          message: `${err.key ?? ref} is in the archived project “${err.project.name}”. Restore the project in the task board's Projects view to take it.`,
        };
      }
      if (err instanceof ArchivedItemError) {
        return {
          ok: false as const,
          reason: "archived" as const,
          message: `${err.key} is archived. Restore it from its view, under Archived on the task board, to take it.`,
        };
      }
      throw err;
    }
  });

  // The promise stays pending while the client listens: settling it would close the subscription.
  // An unreadable database rejects it, which reports the error to the client.
  server.handle(
    watchTasks,
    (_input, { push, signal }) =>
      new Promise<void>((resolve, reject) => {
        const stop = store.onChange((snapshot) => void push(snapshot));
        signal.addEventListener(
          "abort",
          () => {
            stop();
            resolve();
          },
          { once: true },
        );
        store
          .snapshot()
          .then((snapshot) => push(snapshot))
          .catch((err: unknown) => {
            stop();
            reject(err);
          });
      }),
  );

  // Every interactive session gets the task tools and a short note on the board; history loads need none.
  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose !== "interactive") return;
    let note: string[] = [];
    try {
      const agent = { id: request.agentId, metadata: request.metadata };
      const own = await sessionProject(paseo, request, store);
      note = [guidance(own, await settledAccess(agent, store), await store.projects())];
    } catch (err) {
      report(err);
    }
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...note],
    };
  });

  // Several harness modes prompt for plugin tools: `/ptask` asks for updates that would wait on the user.
  // Reading an attached file is approved too, so an agent can look at an item's screenshot.
  const removePermission = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    const response = ownToolApproval(request, toolNames) ?? attachmentReadApproval(request, FILES.attachments);
    if (response === undefined) return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
  });

  // An archived session lets go of its tasks. Its access stays, for a session that continues it.
  const removeArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    await store.release(agent.id).catch(report);
  });

  // A session continuing another after a handoff takes over its tasks and its access, archived or not yet.
  const removeCreate = server.addHook("agent.create.after", async ({ agent }) => {
    const predecessor = predecessorOf(agent);
    if (predecessor === null) return;
    await store.inherit(predecessor, { agentId: agent.id, title: agent.title }).catch(report);
    await store.inheritAccess(predecessor, agent.id).catch(report);
  });

  return () => {
    clearInterval(archiveTimer);
    void removeSettings();
    removeCreate();
    removeArchive();
    removePermission();
    removeOpen();
    uploads.close();
    store.close();
  };
}
