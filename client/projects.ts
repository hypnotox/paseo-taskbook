import type { Project, TaskProjectId } from "../shared/projects";

/** How a new item gets its project, which every item needs, where the place it is created from may name none. */
export type NewItemStart =
  | { kind: "ready"; projectId: TaskProjectId }
  /** The user picks one of these first. */
  | { kind: "pick"; projects: readonly Project[] }
  /** No project exists, so one must be created first. */
  | { kind: "none" };

/**
 * Where a new item starts: in the project the place names (`wanted`), in the only project there
 * is, else in one the user picks. A `wanted` that is no project counts as none.
 */
export function newItemStart(projects: readonly Project[], wanted: TaskProjectId | null): NewItemStart {
  const [first] = projects;
  if (!first) return { kind: "none" };
  if (wanted !== null && projects.some((project) => project.id === wanted)) return { kind: "ready", projectId: wanted };
  return projects.length === 1 ? { kind: "ready", projectId: first.id } : { kind: "pick", projects };
}
