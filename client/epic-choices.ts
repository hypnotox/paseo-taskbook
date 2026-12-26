import type { TaskProjectId } from "../shared/projects";
import { isUnfinished, matchesText, type Task } from "../shared/tasks";

/** A draft can keep its current epic even if closed or archived, but cannot become its own parent. */
export function epicChoices(
  items: readonly Task[],
  projectId: TaskProjectId,
  selfId: number | null,
  parentId: number | null,
  query: string,
): Task[] {
  return items
    .filter(
      (item) =>
        item.kind === "epic" &&
        item.id !== selfId &&
        item.projectId === projectId &&
        (item.id === parentId || (isUnfinished(item) && item.archivedAt === null)) &&
        matchesText(item, query),
    )
    .sort((a, b) => a.number - b.number);
}
