import { activeProjects, canParent, type Project, type TaskProjectId } from "../shared/projects";
import { isUnfinished, matchesText, type Task } from "../shared/tasks";

/** Offer unfinished epics plus the current one, with local choices first. */
export function epicChoices(
  projects: readonly Project[],
  items: readonly Task[],
  projectId: TaskProjectId,
  selfId: number | null,
  parentId: number | null,
  query = "",
): Task[] {
  const eligible = new Set(
    activeProjects(projects)
      .filter((board) => canParent(projects, board.id, projectId))
      .map((board) => board.id),
  );
  return items
    .filter(
      (item) =>
        item.kind === "epic" &&
        item.id !== selfId &&
        eligible.has(item.projectId) &&
        matchesText(item, query) &&
        ((isUnfinished(item) && item.archivedAt === null) || item.id === parentId),
    )
    .sort(
      (a, b) =>
        Number(b.projectId === projectId) - Number(a.projectId === projectId) || a.key.localeCompare(b.key, undefined, { numeric: true }),
    );
}
