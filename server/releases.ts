import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  accessCovers,
  accessReach,
  type HolderPlace,
  OWN_ONLY,
  type Project,
  projectOfPaseo,
  projectText,
  type SessionAccess,
  type TaskProjectId,
} from "../shared/projects.js";
import {
  type AccessRequest,
  projectOfKey,
  type ReleasedItem,
  type ReleasingChange,
  releasedItem,
  releaseNotice,
  type Task,
  type UpdatePatch,
  USER,
} from "../shared/tasks.js";
import { holderPlace, holderPlaces } from "./projects.js";
import { ArchivedProjectError, type HolderPlaces, type Release, type TaskStore } from "./store.js";

/*
 * The user's changes in the apps that can release items for lost access: setting a session's
 * access, linking, unlinking and creating a project for a folder, and moving a held item. Each one
 * asks Paseo where the holders it concerns are before the store's transaction, so no write waits on
 * Paseo, and a failed Paseo call fails the change before anything is written. Each also runs as a
 * preview: the same write rolled back, which says what it would release. After a real change, each
 * agent that lost items gets one notice.
 */

type Paseo = PluginHandlerContext["paseo"];

/** No session's place: a change that releases nothing needs none. */
const NO_PLACES: HolderPlaces = new Map();

/** The access an Access row or `/pboard` asks for, with keys resolved through current and former keys in any case; why not instead. */
function requestedAccess(request: AccessRequest, projects: readonly Project[]): SessionAccess | { refused: string } {
  if (request === "all") return { all: true };
  if (request === "own") return OWN_ONLY;
  const found =
    "keys" in request
      ? request.keys.map((key) => projectOfKey(projects, key.toUpperCase()) ?? { refused: `No project has the key "${key}".` })
      : request.projectIds.map(
          (id) => projects.find((project) => project.id === id) ?? { refused: "One of these projects no longer exists." },
        );
  const added: TaskProjectId[] = [];
  for (const project of found) {
    if ("refused" in project) return project;
    if (!added.includes(project.id)) added.push(project.id);
  }
  return { all: false, added };
}

/**
 * A change to a session's access: what it is now, the items it released, and where the session is
 * when the change needed to know; or why it was not made.
 */
export type AccessChange =
  | { ok: true; access: SessionAccess; projects: readonly Project[]; released: Task[]; place: HolderPlace | null }
  | { ok: false; message: string };

/**
 * Sets the session's access exactly, as `/pboard` and the Access row ask for it, releasing what it
 * holds outside it; with `dryRun`, only works out what that would release. Paseo is asked where the
 * session is only when it holds items. Throws, changing nothing, when Paseo cannot say.
 */
export async function changeAccess(
  store: TaskStore,
  paseo: Paseo,
  agentId: string,
  request: AccessRequest,
  dryRun: boolean,
): Promise<AccessChange> {
  const projects = await store.projects();
  const wanted = requestedAccess(request, projects);
  if ("refused" in wanted) return { ok: false, message: wanted.refused };
  const places = (await store.holders()).includes(agentId) ? await holderPlaces(paseo, [agentId]) : NO_PLACES;
  try {
    const released = await store.setAccess(agentId, wanted, { places, actor: USER, dryRun });
    return { ok: true, access: wanted, projects, released, place: places.get(agentId) ?? null };
  } catch (err) {
    if (!(err instanceof ArchivedProjectError)) throw err;
    return {
      ok: false,
      message: `The project ${projectText(err.project)} is archived; restore it in the task board's Projects view to add it.`,
    };
  }
}

/**
 * What a changed access covers, as the agent is told it: with the session's own project where
 * Paseo says, asked now when the change did not; without naming it when Paseo cannot say.
 */
export async function changedReach(paseo: Paseo, agentId: string, changed: Extract<AccessChange, { ok: true }>): Promise<string> {
  const place = changed.place ?? (await holderPlace(paseo, agentId).catch(() => null));
  const own = place?.kind === "folder" ? projectOfPaseo(changed.projects, place.paseoProjectId) : null;
  return accessReach(own, changed.access, changed.projects);
}

/** Where every session that holds items is: a change to a folder's link can concern any of them. */
export async function placesOfHolders(store: TaskStore, paseo: Paseo): Promise<HolderPlaces> {
  return holderPlaces(paseo, await store.holders());
}

/**
 * Where the holder of the item is, when the user's change `patch` moves it to a project its
 * holder's access might not cover; null when the change cannot release anything: the item is not
 * held, does not move, or moves to a project the holder has added or reaches with `all`, which no
 * own project changes. Throws as `holderPlaces` does.
 */
export async function placesForUpdate(store: TaskStore, paseo: Paseo, id: number, patch: UpdatePatch): Promise<HolderPlaces | null> {
  const before = await store.get(id);
  const holder = before?.assignee?.agentId;
  if (!before || holder === undefined || patch.projectId === undefined || patch.projectId === before.projectId) return null;
  const target = (await store.projects()).find((project) => project.id === patch.projectId);
  const { access } = await store.access(holder);
  if (target && accessCovers(access, { kind: "none" }, target)) return null;
  return holderPlaces(paseo, [holder]);
}

/** The released items as the apps list them. */
export const releasedItems = (released: readonly Task[]): ReleasedItem[] => released.flatMap((task) => releasedItem(task) ?? []);

/**
 * Tells each agent that lost items in a change one notice, `change(agentId)` first, queued behind a
 * running turn. Returns the sessions, by title or agent id, whose agents could not be told; a
 * session Paseo no longer knows is not told and not named.
 */
export async function tellReleased(
  paseo: Paseo,
  released: readonly Task[],
  places: HolderPlaces,
  change: (agentId: string) => string,
): Promise<string[]> {
  const byHolder = new Map<string, { name: string; keys: string[] }>();
  for (const task of released) {
    if (!task.assignee) continue;
    const { agentId, title } = task.assignee;
    const entry = byHolder.get(agentId) ?? { name: title ?? agentId, keys: [] };
    entry.keys.push(task.key);
    byHolder.set(agentId, entry);
  }
  const untold = await Promise.all(
    [...byHolder].map(async ([agentId, { name, keys }]) => {
      if (places.get(agentId)?.kind === "gone") return null;
      try {
        await paseo.agents.ref(agentId).send(releaseNotice(change(agentId), keys), { activeTurnBehavior: "queue" });
        return null;
      } catch {
        return name;
      }
    }),
  );
  return untold.filter((name) => name !== null);
}

/** How a change to a folder's link reads to an agent that lost items by it: the session's own project now. */
export function linkChangeText(projects: readonly Project[], places: HolderPlaces): (agentId: string) => string {
  return (agentId) => {
    const place = places.get(agentId);
    const own = place?.kind === "folder" ? projectOfPaseo(projects, place.paseoProjectId) : null;
    const now =
      own?.kind === "linked"
        ? `this session's own project is now ${projectText(own.project)}`
        : "this session's folder has no task project now";
    return `The user changed which task project a folder is linked to, and ${now}.`;
  };
}

/** How a move reads to the agent of the item's holder. */
export const moveText = (task: Task) => `The user moved ${task.key} to the project ${task.projectName}.`;

/**
 * What a change to a folder's link or to an item would release, worked out as the change itself
 * does and rolled back. Asks Paseo for the holders' places as the change does, and throws as it.
 */
export async function previewRelease(
  store: TaskStore,
  paseo: Paseo,
  change: Exclude<ReleasingChange, { kind: "access" }>,
): Promise<Task[]> {
  const preview = (places: HolderPlaces): Release => ({ places, actor: USER, dryRun: true });
  switch (change.kind) {
    case "link":
      return (await store.linkProjectReleasing(change.id, change.paseoProjectId, preview(await placesOfHolders(store, paseo)))).released;
    case "unlink":
      return (await store.unlinkProjectReleasing(change.paseoProjectId, preview(await placesOfHolders(store, paseo)))).released;
    case "create":
      if (change.project.paseoProjectId === undefined) return [];
      return (await store.createProjectReleasing(change.project, preview(await placesOfHolders(store, paseo)))).released;
    case "update": {
      const places = await placesForUpdate(store, paseo, change.id, change.patch);
      return places === null ? [] : (await store.updateReleasing(change.id, change.patch, USER, preview(places))).released;
    }
    default:
      // A new change must say here how it is previewed.
      return change satisfies never;
  }
}
