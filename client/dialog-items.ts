import type { Project } from "../shared/projects";
import { type ItemStatus, isUnfinished, matchesText, type Task } from "../shared/tasks";

const URGENCY: readonly ItemStatus[] = ["review", "in_progress", "open", "todo", "backlog"];
const byUrgency = (a: Task, b: Task) => URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status);

/** A session's assignments can include notes and unlisted projects. Never repeat them in a project group. */
export function dialogItems(tasks: readonly Task[], agentId: string | undefined, listed: readonly Project[], query: string) {
  const assigned: Task[] = [];
  const groups = listed.map<{ project: Project; items: Task[] }>((project) => ({ project, items: [] }));
  const byProject = new Map(groups.map(({ project, items }) => [project.id, items]));
  for (const task of tasks) {
    if (!isUnfinished(task)) continue;
    const held = agentId !== undefined && task.assignee?.agentId === agentId;
    const items = held ? assigned : task.kind === "note" ? undefined : byProject.get(task.projectId);
    if (items && matchesText(task, query)) items.push(task);
  }
  for (const group of groups) group.items.sort(byUrgency);
  return { assigned: assigned.sort(byUrgency), groups: groups.filter((group) => group.items.length > 0) };
}
