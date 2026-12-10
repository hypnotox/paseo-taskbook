import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import type { Project } from "../shared/tasks.js";

type Paseo = PluginHandlerContext["paseo"];

const TTL_MS = 15_000;
let cache: { at: number; value: Promise<Project[]> } | null = null;

/** Paseo's projects with their shown names, cached briefly. */
export function listProjects(paseo: Paseo): Promise<Project[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const value = paseo.projects.list().then((result) =>
    result.projects
      .map((project) => ({
        id: project.projectId,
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

export function nameResolver(paseo: Paseo) {
  return async (projectId: string) => (await listProjects(paseo)).find((p) => p.id === projectId)?.name ?? null;
}

/** The project of the agent's workspace, else the project whose root holds the agent's cwd. */
export async function projectOfAgent(paseo: Paseo, agent: Pick<PluginHookAgent, "cwd" | "workspaceId">): Promise<Project | null> {
  const projects = await listProjects(paseo);
  if (agent.workspaceId) {
    try {
      const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
      const found = projects.find((p) => p.id === workspace?.projectId);
      if (found) return found;
    } catch {
      // Fall back to the cwd.
    }
  }
  const inside = projects.filter((p) => agent.cwd === p.rootPath || agent.cwd.startsWith(`${p.rootPath}/`));
  return inside.sort((a, b) => b.rootPath.length - a.rootPath.length)[0] ?? null;
}

/**
 * Finds a project by id, name (case-insensitive) or root path. Throws with the known projects
 * when none or several match, so an agent can correct itself.
 */
export async function findProject(paseo: Paseo, reference: string): Promise<Project> {
  const projects = await listProjects(paseo);
  const wanted = reference.trim();
  const lower = wanted.toLowerCase();
  const exact = projects.filter((p) => p.id === wanted || p.rootPath === wanted || p.name.toLowerCase() === lower);
  const [match] = exact;
  if (match && exact.length === 1) return match;
  const known = projects.map((p) => `${p.name} (${p.id})`).join(", ");
  if (exact.length > 1) {
    throw new Error(
      `"${reference}" names several projects; pass the id instead. Matches: ${exact.map((p) => `${p.name} (${p.id}, ${p.rootPath})`).join(", ")}`,
    );
  }
  throw new Error(`No project "${reference}". Known projects: ${known}`);
}
