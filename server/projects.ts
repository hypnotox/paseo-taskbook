import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import {
  type HolderPlace,
  type PaseoProject,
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

/**
 * The session's task project: the one linked to its workspace's Paseo project, else to the Paseo
 * project whose root holds its cwd. Resolved on each call, so a link made while the session runs
 * takes effect at once. A folder linked to an archived project has none, and the result names it.
 */
export async function sessionProject(
  paseo: Paseo,
  agent: Pick<PluginHookAgent, "cwd" | "workspaceId">,
  store: TaskStore,
): Promise<ProjectResolution> {
  const listed = await paseoProjects(paseo, store);
  const projects = await store.projects();
  if (agent.workspaceId) {
    try {
      const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
      const ofWorkspace = paseoProjectIdOf(workspace?.projectId);
      if (ofWorkspace) return projectOfPaseo(projects, ofWorkspace);
    } catch {
      // Fall back to the cwd.
    }
  }
  return projectOfPaseo(projects, paseoProjectAt(listed, agent.cwd)?.id ?? null);
}

/**
 * Where a session that holds items is, asked of Paseo before a change and outside any store
 * transaction: `gone` when Paseo no longer knows the session, else the Paseo project of its
 * workspace, or for a session without one (or a workspace Paseo names no project for) the one
 * whose root holds its cwd. Unlike `sessionProject`, a failed Paseo call is no fallback: it throws,
 * naming the session, so the change fails instead of acting on a guess.
 */
export async function holderPlace(paseo: Paseo, agentId: string): Promise<HolderPlace> {
  try {
    const found = await paseo.agents.ref(agentId).refresh();
    if (!found) return { kind: "gone" };
    const { workspaceId, cwd } = found.agent;
    if (workspaceId) {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh();
      const ofWorkspace = paseoProjectIdOf(workspace?.projectId);
      if (ofWorkspace) return { kind: "folder", paseoProjectId: ofWorkspace };
    }
    return { kind: "folder", paseoProjectId: paseoProjectAt(await listPaseoProjects(paseo), cwd)?.id ?? null };
  } catch (err) {
    throw new Error(`Could not find where the session ${agentId} is: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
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
