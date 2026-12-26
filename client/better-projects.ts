import { PROJECT_TREE_KEY, type ProjectTree, type ProjectTreeDirectory, readTree } from "paseo-plugin-core/contracts/better-projects";
import { useMemo, useSyncExternalStore } from "react";
import {
  activeProjects,
  type PaseoProject,
  type PaseoProjectId,
  type Project,
  projectOfPaseo,
  type TaskProjectId,
} from "../shared/projects";
import { cleanKey, projectOfKey } from "../shared/tasks";

// Better Projects publishes immutable snapshots in this app, keyed by Paseo server ID.
const scope: typeof globalThis & { [PROJECT_TREE_KEY]?: ProjectTreeDirectory } = globalThis;
const disconnected = () => () => {};
const noHosts = () => undefined;

export function useBetterProjects(hostId: string): ProjectTree | null {
  const candidate = scope[PROJECT_TREE_KEY];
  const directory = typeof candidate?.read === "function" && typeof candidate.subscribe === "function" ? candidate : undefined;
  const hosts = useSyncExternalStore(directory?.subscribe ?? disconnected, directory?.read ?? noHosts);
  return useMemo(() => readTree(hosts, hostId), [hosts, hostId]);
}

export interface KeyHint {
  key: string;
  owner: Project | null;
}

/** Keys are suggestions only. A reserved key can identify a board but cannot create another. */
export function keyHint(org: ProjectTree | null, id: PaseoProjectId, projects: readonly Project[]): KeyHint | null {
  const key = cleanKey(org?.projects[id]?.key ?? "");
  return key ? { key, owner: projectOfKey(projects, key) } : null;
}

/** An untouched name-based suggestion stays the daemon's decision. */
export function projectKeyInput(typed: string | null, hint: KeyHint | null): string | undefined {
  if (typed?.trim()) return typed;
  return hint?.owner === null ? hint.key : undefined;
}

/** A reserved key changes the suggestion, but only a project board occupies a folder. */
export function creationFolders(org: ProjectTree | null, folders: readonly PaseoProject[], projects: readonly Project[]) {
  return folders
    .filter((folder) => projectOfPaseo(projects, folder.id).kind === "unlinked")
    .map((folder) => ({ folder, hint: keyHint(org, folder.id, projects) }));
}

interface Family {
  parents: Set<TaskProjectId>;
  children: Set<TaskProjectId>;
  descendants: Set<TaskProjectId>;
}
export type Hierarchy = ReadonlyMap<TaskProjectId, Family>;

/** Follow each folder's path through the project boards, ignoring any overlapping meta boards. */
export function projectHierarchy(org: ProjectTree | null, projects: readonly Project[]): Hierarchy {
  const families = new Map<TaskProjectId, Family>();
  if (!org) return families;
  const linked = new Map<string, TaskProjectId>();
  for (const project of activeProjects(projects)) {
    if (project.kind !== "project") continue;
    for (const link of project.links) linked.set(link.paseoProjectId, project.id);
  }
  function family(id: TaskProjectId): Family {
    let entry = families.get(id);
    if (!entry) {
      entry = { parents: new Set(), children: new Set(), descendants: new Set() };
      families.set(id, entry);
    }
    return entry;
  }
  for (const [id, board] of linked) {
    let parent: string | undefined = org.projects[id]?.parent;
    let nearest = true;
    const visited = new Set([`p:${id}`]);
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const ref = parent.slice(2);
      if (parent.startsWith("f:")) {
        parent = org.folders[ref]?.parent;
        continue;
      }
      if (!parent.startsWith("p:") || !org.projects[ref]) break;
      const ancestor = linked.get(ref);
      if (ancestor && ancestor !== board) {
        family(ancestor).descendants.add(board);
        if (nearest) {
          family(ancestor).children.add(board);
          family(board).parents.add(ancestor);
          nearest = false;
        }
      }
      parent = org.projects[ref]?.parent;
    }
  }
  return families;
}

/** The selected board owns new items. Combined views only add other boards to the list. */
export function boardFilter(projects: readonly Project[], hierarchy: Hierarchy, selected: TaskProjectId | null, combined: boolean) {
  const choices = activeProjects(projects);
  const board = choices.find((project) => project.id === selected);
  if (!board) return { choices, ids: null, additionalCount: 0 };

  const additional = new Set<TaskProjectId>();
  if (board.kind === "meta") {
    for (const link of board.links) {
      const match = projectOfPaseo(choices, link.paseoProjectId);
      if (match.kind === "linked") additional.add(match.project.id);
    }
  } else {
    for (const id of hierarchy.get(board.id)?.descendants ?? []) additional.add(id);
  }
  const ids = new Set([board.id, ...(combined ? additional : [])]);
  return { choices, ids, additionalCount: additional.size };
}
