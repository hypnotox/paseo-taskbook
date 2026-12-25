import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import {
  type HolderPlace,
  type PaseoProject,
  type PaseoProjectId,
  type ProjectResolution,
  paseoProjectIdOf,
  paseoProjectIdSchema,
  projectOfPaseo,
} from "../shared/projects.js";
import type { HolderPlaces, TaskStore } from "./store.js";

type Paseo = PluginHandlerContext["paseo"];

const TTL_MS = 15_000;
let cache: { at: number; value: Promise<PaseoProject[]> } | null = null;

/** Paseo's projects with their shown names, cached briefly. */
function listPaseoProjects(paseo: Paseo): Promise<PaseoProject[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const value = paseo.projects.list().then((result) =>
    result.projects
      .map((project) => ({
        id: paseoProjectIdSchema.parse(project.projectId),
        name: project.projectCustomName || project.projectDisplayName,
        rootPath: project.projectRootPath,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  const entry = { at: Date.now(), value };
  cache = entry;
  value.catch(() => {
    if (cache === entry) cache = null;
  });
  return value;
}

/**
 * Paseo's projects, the folders a task project can be linked to. Every read also brings the
 * links' last-known names and root paths in the store up to date, which writes only on a difference.
 */
export async function paseoProjects(paseo: Paseo, store: TaskStore): Promise<PaseoProject[]> {
  const listed = await listPaseoProjects(paseo);
  await store.refreshLinks(listed);
  return listed;
}

/** The Paseo project whose root holds `cwd`, the deepest when roots nest; null when none does. */
export function paseoProjectAt(listed: readonly PaseoProject[], cwd: string): PaseoProject | null {
  const inside = listed.filter((project) => cwd === project.rootPath || cwd.startsWith(`${project.rootPath}/`));
  return inside.sort((a, b) => b.rootPath.length - a.rootPath.length)[0] ?? null;
}

/** Where the calling session is, as its tools resolve it at each call. */
export interface SessionLocation {
  /** Its task project, or why it has none. */
  own: ProjectResolution;
  /**
   * Its place for a release, when every Paseo call answered; null when its workspace could not be
   * looked up and its cwd stood in, which is a guess no release may act on.
   */
  place: HolderPlace | null;
}

/**
 * Where the session is: the Paseo project of its workspace, else the one whose root holds its cwd,
 * and the task project linked to that. Resolved on each call, so a link made while the session runs
 * takes effect at once. A folder linked to an archived project has none, and the result names it.
 * A failed workspace lookup falls back to the cwd, so the tools keep working, but leaves no place.
 */
export async function sessionLocation(
  paseo: Paseo,
  agent: Pick<PluginHookAgent, "cwd" | "workspaceId">,
  store: TaskStore,
): Promise<SessionLocation> {
  const listed = await paseoProjects(paseo, store);
  const projects = await store.projects();
  let certain = true;
  if (agent.workspaceId) {
    try {
      const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
      const ofWorkspace = paseoProjectIdOf(workspace?.projectId);
      if (ofWorkspace) return { own: projectOfPaseo(projects, ofWorkspace), place: { kind: "folder", paseoProjectId: ofWorkspace } };
    } catch {
      certain = false;
    }
  }
  const paseoProjectId = paseoProjectAt(listed, agent.cwd)?.id ?? null;
  return { own: projectOfPaseo(projects, paseoProjectId), place: certain ? { kind: "folder", paseoProjectId } : null };
}

/** The session's task project, or why it has none: `sessionLocation` without the place. */
export async function sessionProject(
  paseo: Paseo,
  agent: Pick<PluginHookAgent, "cwd" | "workspaceId">,
  store: TaskStore,
): Promise<ProjectResolution> {
  return (await sessionLocation(paseo, agent, store)).own;
}

/** A session as Paseo reports it. */
export type PaseoSession = NonNullable<Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>>>["agent"];

/**
 * Another session and the Paseo project its folder is in, asked of Paseo before a change and
 * outside any store transaction; null when Paseo no longer knows the session. The Paseo project is
 * its workspace's, or for a session without one (or a workspace Paseo names no project for) the one
 * whose root holds its cwd. Unlike `sessionLocation`, a failed Paseo call is no fallback: it throws,
 * naming the session, so the change fails instead of acting on a guess.
 */
export async function sessionPlace(
  paseo: Paseo,
  agentId: string,
): Promise<{ session: PaseoSession; paseoProjectId: PaseoProjectId | null } | null> {
  try {
    const found = await paseo.agents.ref(agentId).refresh();
    if (!found) return null;
    const { workspaceId, cwd } = found.agent;
    if (workspaceId) {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh();
      const ofWorkspace = paseoProjectIdOf(workspace?.projectId);
      if (ofWorkspace) return { session: found.agent, paseoProjectId: ofWorkspace };
    }
    return { session: found.agent, paseoProjectId: paseoProjectAt(await listPaseoProjects(paseo), cwd)?.id ?? null };
  } catch (err) {
    throw new Error(`Could not find where the session ${agentId} is: ${errorMessage(err)}`, { cause: err });
  }
}

/** Where a session that holds items is, for a release: `gone` when Paseo no longer knows it. Throws as `sessionPlace`. */
export async function holderPlace(paseo: Paseo, agentId: string): Promise<HolderPlace> {
  const found = await sessionPlace(paseo, agentId);
  return found ? { kind: "folder", paseoProjectId: found.paseoProjectId } : { kind: "gone" };
}

/** `holderPlace` for each of the sessions, for one change; throws for the first that fails. */
export async function holderPlaces(paseo: Paseo, agentIds: readonly string[]): Promise<HolderPlaces> {
  const unique = [...new Set(agentIds)];
  return new Map(await Promise.all(unique.map(async (agentId) => [agentId, await holderPlace(paseo, agentId)] as const)));
}

/** Why a session has no task project, as its tools tell it. */
export function noProjectReason(resolution: Exclude<ProjectResolution, { kind: "linked" }>, cwd: string): string {
  switch (resolution.kind) {
    case "none":
      return `Your cwd ${cwd} is in no Paseo project, so this session has no task project.`;
    case "unlinked":
      return "This session's folder is linked to no task project; the user can link it or create a project in the Paseo app.";
    case "archived":
      return `This session's folder is linked to the archived project ${resolution.project.name}; the user can restore it or link the folder to another project in the Paseo app.`;
    default:
      // A new cause must get its own wording here.
      return resolution satisfies never;
  }
}
