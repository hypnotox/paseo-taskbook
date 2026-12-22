import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  accessCovers,
  accessReach,
  effectiveAccess,
  type HolderPlace,
  OWN_ONLY,
  type PaseoProjectId,
  type Project,
  projectOfPaseo,
  projectText,
  type SessionAccess,
  type StoredSessionAccess,
  type TaskProjectId,
} from "../shared/projects.js";
import {
  type AccessRequest,
  type NewProject,
  projectKeyOf,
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
import { ArchivedProjectError, type HolderPlaces, NeedsHolderPlaces, type Release, type Releasing, type TaskStore } from "./store.js";

/*
 * The user's changes in the apps that can release items for lost access: setting a session's
 * access, linking, unlinking and creating a project for a folder, and moving a held item. Each one
 * asks Paseo where the holders it concerns are before the store's transaction, so no write waits on
 * Paseo, and a failed Paseo call fails the change before anything is written. Each is one function
 * that takes `dryRun`, so the preview, the same write rolled back, resolves and writes as the change
 * does. After a real change, each agent that lost items gets one notice: from `tellReleased`, or
 * from the app for an access change.
 */

type Paseo = PluginHandlerContext["paseo"];

/** No session's place: a change that releases nothing needs none. */
const NO_PLACES: HolderPlaces = new Map();

/** The access an Access row or `/pboard` asks for, with keys resolved through current and former keys in any case; why not instead. */
function requestedAccess(request: AccessRequest, projects: readonly Project[]): StoredSessionAccess | { refused: string } {
  if (request === "default") return "default";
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
  | { ok: true; access: StoredSessionAccess; projects: readonly Project[]; released: Task[]; place: HolderPlace | null }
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
  if (typeof wanted === "object" && "refused" in wanted) return { ok: false, message: wanted.refused };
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
  if (changed.access === "default" && own === null) return "this session's project default (use task_projects for the current reach)";
  const effective = effectiveAccess(changed.access, own ?? { kind: "none" }, changed.projects);
  return accessReach(own, effective, changed.projects);
}

/**
 * A change from the apps that released items for lost access, or with `dryRun` would: its result,
 * the items, and what the agents that lost them are told.
 */
export interface Released<T> {
  result: T;
  /** The released items as they were held, holder included, under the keys they have after the change. */
  released: Task[];
  /** The released items as the apps list them: a moved item under the key the user was editing. */
  listed: ReleasedItem[];
  /** Where the holders the change concerned are, as Paseo said before it. */
  places: HolderPlaces;
  /** How the change reads to the agent of a holder that lost items by it. */
  says: (agentId: string) => string;
}

/** The released items as the apps list them. */
export const releasedItems = (released: readonly Task[]): ReleasedItem[] => released.flatMap((task) => releasedItem(task) ?? []);

/**
 * A change to the link of the Paseo project `changed`, made by `write` with every holder's place,
 * since any holder can be in that folder. Its result is the project the change linked or unlinked.
 */
async function linkChange(
  store: TaskStore,
  paseo: Paseo,
  changed: PaseoProjectId,
  write: (release: Release) => Promise<Releasing<Project>>,
  dryRun: boolean,
): Promise<Released<Project>> {
  const places = await holderPlaces(paseo, await store.holders());
  const { result, released } = await write({ places, actor: USER, dryRun });
  const linked = result.links.some((link) => link.paseoProjectId === changed) ? result : null;
  return { result, released, listed: releasedItems(released), places, says: linkChangeText(changed, linked, places) };
}

/** Links a folder to the project `id`, moving a link it has to another project; see `linkChange`. */
export const linkFolder = (store: TaskStore, paseo: Paseo, id: TaskProjectId, paseoProjectId: PaseoProjectId, dryRun: boolean) =>
  linkChange(store, paseo, paseoProjectId, (release) => store.linkProjectReleasing(id, paseoProjectId, release), dryRun);

/** Removes a folder's link; see `linkChange`. */
export const unlinkFolder = (store: TaskStore, paseo: Paseo, paseoProjectId: PaseoProjectId, dryRun: boolean) =>
  linkChange(store, paseo, paseoProjectId, (release) => store.unlinkProjectReleasing(paseoProjectId, release), dryRun);

/** Creates a project linked to a folder in the same change; see `linkChange`. */
export const createForFolder = (store: TaskStore, paseo: Paseo, input: NewProject & { paseoProjectId: PaseoProjectId }, dryRun: boolean) =>
  linkChange(store, paseo, input.paseoProjectId, (release) => store.createProjectReleasing(input, release), dryRun);

/**
 * How a change to the link of the Paseo project `changed` reads to an agent that lost items by it:
 * for a session in that folder, its own project now, `linked`; for any other, only that the user
 * changed another folder's link, since its own project stayed as it was.
 */
function linkChangeText(changed: PaseoProjectId, linked: Project | null, places: HolderPlaces): (agentId: string) => string {
  return (agentId) => {
    const place = places.get(agentId);
    if (place?.kind !== "folder" || place.paseoProjectId !== changed)
      return "The user changed which task project another folder is linked to.";
    const now = linked ? `its own project is now ${projectText(linked)}` : "that folder has no task project now";
    return `The user changed which task project this session's folder is linked to, and ${now}.`;
  };
}

/**
 * Runs a project change that only needs Paseo places for `"default"` holders when it narrows or
 * archives a widened project; if the store signals `NeedsHolderPlaces`, fetches those places from
 * Paseo and retries inside a fresh transaction (preventing TOCTOU races).
 */
async function withNeededPlaces<T>(
  paseo: Paseo,
  run: (places: HolderPlaces) => Promise<Releasing<T>>,
): Promise<{ outcome: Releasing<T>; places: HolderPlaces }> {
  const MAX_ATTEMPTS = 4;
  let places: HolderPlaces = NO_PLACES;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return { outcome: await run(places), places };
    } catch (err) {
      if (!(err instanceof NeedsHolderPlaces)) throw err;
      if (attempt === MAX_ATTEMPTS - 1) throw new Error("Held items changed while checking sessions; try again.", { cause: err });
      const resolved = await holderPlaces(paseo, err.holders);
      places = new Map([...places, ...resolved]);
    }
  }
  throw new Error("Held items changed while checking sessions; try again.");
}

/**
 * Sets a project's default access, releasing items held outside it by `"default"` sessions in that
 * project when narrowing; skips Paseo completely when widening or when no `"default"` holder could
 * lose items.
 */
export async function changeProjectDefaultAccess(
  store: TaskStore,
  paseo: Paseo,
  id: TaskProjectId,
  access: SessionAccess,
  dryRun: boolean,
): Promise<Released<Project>> {
  const { outcome, places } = await withNeededPlaces(paseo, (resolved) =>
    store.setProjectDefaultAccess(id, access, { places: resolved, actor: USER, dryRun }),
  );
  return {
    result: outcome.result,
    released: outcome.released,
    listed: releasedItems(outcome.released),
    places,
    says: () => `The user changed the default access of project ${projectText(outcome.result)}.`,
  };
}

/**
 * Archives a project, releasing its own items as `released` events and any cross-project items held
 * by `"default"` sessions in its linked folders as `revoked` events; skips Paseo when the project
 * has no widened default access or no linked folders.
 */
export async function archiveFolderProject(store: TaskStore, paseo: Paseo, id: TaskProjectId, dryRun: boolean): Promise<Released<Project>> {
  const { outcome, places } = await withNeededPlaces(paseo, (resolved) =>
    store.archiveProjectReleasing(id, { places: resolved, actor: USER, dryRun }),
  );
  return {
    result: outcome.result,
    released: outcome.released,
    listed: releasedItems(outcome.released),
    places,
    says: () => `The user archived project ${projectText(outcome.result)}, so this session's folder has no task project now.`,
  };
}

/**
 * Where the holder of `before` is, when the user's change `patch` moves it to a project its
 * holder's access might not cover; null when the change cannot release anything: the item is not
 * held, does not move, or moves to a project the holder explicitly added or reaches with `all`,
 * which no own project changes. Throws as `holderPlaces` does.
 */
async function placesForMove(store: TaskStore, paseo: Paseo, before: Task, patch: UpdatePatch): Promise<HolderPlaces | null> {
  const holder = before.assignee?.agentId;
  if (holder === undefined || patch.projectId === undefined || patch.projectId === before.projectId) return null;
  const target = (await store.projects()).find((project) => project.id === patch.projectId);
  const { access } = await store.access(holder);
  if (access !== "default" && target && accessCovers(access, { kind: "none" }, target)) return null;
  return holderPlaces(paseo, [holder]);
}

/**
 * The user's change `patch` to the item `id`, which releases the item when it moves outside its
 * holder's access. Paseo is asked where the holder is only when the move can release it.
 */
export async function updateItem(store: TaskStore, paseo: Paseo, id: number, patch: UpdatePatch, dryRun: boolean): Promise<Released<Task>> {
  // Null for an item the store refuses to change, which `update` then says why.
  const before = await store.get(id);
  const places = before === null ? null : await placesForMove(store, paseo, before, patch);
  const { result, released } =
    places === null
      ? { result: await store.update(id, patch, USER, { dryRun }), released: [] }
      : await store.updateReleasing(id, patch, USER, { places, actor: USER, dryRun });
  // The user and the agent know the item by the key it had before the move.
  const key = before?.key ?? result.key;
  return {
    result,
    released,
    listed: releasedItems(released.map((task) => (task.id === id ? { ...task, key } : task))),
    places: places ?? NO_PLACES,
    says: () =>
      `The user moved ${key} to the project ${projectText({ name: result.projectName, key: projectKeyOf(result) })}, where it is now ${result.key}.`,
  };
}

/**
 * Tells each agent that lost items in a change one notice, `says(agentId)` first, queued behind a
 * running turn. Returns the sessions, by title or agent id, whose agents could not be told; a
 * session Paseo no longer knows is not told and not named.
 */
export async function tellReleased(paseo: Paseo, { released, places, says }: Released<unknown>): Promise<string[]> {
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
        await paseo.agents.ref(agentId).send(releaseNotice(says(agentId), keys), { activeTurnBehavior: "queue" });
        return null;
      } catch {
        return name;
      }
    }),
  );
  return untold.filter((name) => name !== null);
}

/**
 * What a change to a folder's link or to an item would release, as the apps list it: the change
 * itself, rolled back. Asks Paseo for the holders' places as the change does, and throws as it.
 */
export async function previewRelease(
  store: TaskStore,
  paseo: Paseo,
  change: Exclude<ReleasingChange, { kind: "access" }>,
): Promise<ReleasedItem[]> {
  switch (change.kind) {
    case "link":
      return (await linkFolder(store, paseo, change.id, change.paseoProjectId, true)).listed;
    case "unlink":
      return (await unlinkFolder(store, paseo, change.paseoProjectId, true)).listed;
    case "create": {
      const { paseoProjectId } = change.project;
      // A project without a folder releases nothing.
      return paseoProjectId === undefined ? [] : (await createForFolder(store, paseo, { ...change.project, paseoProjectId }, true)).listed;
    }
    case "update":
      return (await updateItem(store, paseo, change.id, change.patch, true)).listed;
    case "project-default-access":
      return (await changeProjectDefaultAccess(store, paseo, change.id, change.access, true)).listed;
    case "archive-project":
      return (await archiveFolderProject(store, paseo, change.id, true)).listed;
    default:
      // A new change must say here how it is previewed.
      return change satisfies never;
  }
}
