import { useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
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
// Only consume the presentation fields used here. An unavailable peer can retain stale data.
const directoryKey = Symbol.for("paseo.better-projects.tree.v1");
interface Directory {
  read(): ReadonlyMap<string, unknown>;
  subscribe(listener: () => void): () => void;
}
const scope: typeof globalThis & { [directoryKey]?: Directory } = globalThis;
const disconnected = () => () => {};
const noHosts = () => undefined;
const node = z.object({ parent: z.string().optional() });
const tree = z.object({
  projects: z.record(z.string(), node.extend({ key: z.string().optional() })),
  folders: z.record(z.string(), node),
});
export type ProjectTree = z.infer<typeof tree>;
const peer = z.object({ unavailable: z.literal(false), org: tree });

export function readTree(hosts: ReadonlyMap<string, unknown> | undefined, hostId: string): ProjectTree | null {
  const parsed = peer.safeParse(hosts?.get(hostId));
  return parsed.success ? parsed.data.org : null;
}

export function useBetterProjects(hostId: string): ProjectTree | null {
  const candidate = scope[directoryKey];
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

/** Only offer creation here when it would leave all existing links and reservations intact. */
export function creationFolders(org: ProjectTree | null, folders: readonly PaseoProject[], projects: readonly Project[]) {
  if (!org) return [];
  return folders.flatMap((folder) => {
    const hint = keyHint(org, folder.id, projects);
    return hint && !hint.owner && projectOfPaseo(projects, folder.id).kind === "unlinked" ? [{ folder, hint }] : [];
  });
}

interface Family {
  parents: Set<TaskProjectId>;
  children: Set<TaskProjectId>;
  descendants: Set<TaskProjectId>;
}
export type Hierarchy = ReadonlyMap<TaskProjectId, Family>;

/**
 * Follow each checkout's own path, never a graph of boards. Two checkouts can share a board
 * without making the children of one checkout descendants of the other's parent.
 */
export function projectHierarchy(org: ProjectTree | null, projects: readonly Project[]): Hierarchy {
  const families = new Map<TaskProjectId, Family>();
  if (!org) return families;
  const linked = new Map<string, TaskProjectId>();
  for (const project of activeProjects(projects)) {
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

/** Include empty parents in the picker when they have work below them. */
export function boardFilter(
  projects: readonly Project[],
  hierarchy: Hierarchy,
  populated: ReadonlySet<TaskProjectId>,
  selected: TaskProjectId | null,
  includeDescendants: boolean,
) {
  const choices = activeProjects(projects).filter(
    (p) => p.id === selected || populated.has(p.id) || Array.from(hierarchy.get(p.id)?.descendants ?? []).some((id) => populated.has(id)),
  );
  const descendants = selected ? hierarchy.get(selected)?.descendants : undefined;
  const ids = selected ? new Set([selected, ...(includeDescendants && descendants ? descendants : [])]) : null;
  return { choices, ids, descendantCount: descendants?.size ?? 0 };
}
