import { type ItemStatus, isUnfinished, matchesText, STATUS_LABEL, type Task } from "../shared/tasks";

const TASK_ORDER: readonly ItemStatus[] = ["review", "in_progress", "todo", "backlog", "done", "cancelled"];
const NOTE_ORDER: readonly ItemStatus[] = ["open", "processed", "discarded"];
const byStatus = (a: Task, b: Task) => TASK_ORDER.indexOf(a.status) - TASK_ORDER.indexOf(b.status);

interface Group {
  id: string;
  open: boolean;
  tasks: Task[];
  epic?: Task;
  status?: ItemStatus;
  label: string;
}

/** Searching temporarily reveals matches without changing the saved collapse choices. */
export function boardGroups(
  items: readonly Task[],
  grouping: "status" | "epic" | "notes",
  query: string,
  toggled: ReadonlySet<string>,
): Group[] {
  const searching = !!query.trim();
  const open = (id: string, initial: boolean) => searching || initial !== toggled.has(id);
  const relevant = items.filter((item) => (item.kind === "note") === (grouping === "notes"));
  const shown = relevant.filter((item) => matchesText(item, query));
  if (grouping !== "epic") {
    const order = grouping === "notes" ? NOTE_ORDER : TASK_ORDER;
    return order.flatMap((status) => {
      const tasks = shown.filter((item) => item.status === status);
      return tasks[0] ? [{ id: status, status, label: STATUS_LABEL[status], open: open(status, isUnfinished(tasks[0])), tasks }] : [];
    });
  }
  // Retain a parent as context when only a child matches. Its board can also be outside the filter.
  const epics = relevant
    .filter((item) => item.kind === "epic")
    .sort((a, b) => byStatus(a, b) || a.key.localeCompare(b.key, undefined, { numeric: true }));
  const children = new Map<number, Task[]>(epics.map((epic) => [epic.id, []]));
  const loose: Task[] = [];
  const outside: Task[] = [];
  for (const task of shown) {
    if (task.kind === "task") (task.parentId === null ? loose : (children.get(task.parentId) ?? outside)).push(task);
  }
  const groups: Group[] = [];
  for (const epic of epics) {
    const tasks = children.get(epic.id) ?? [];
    if (!tasks.length && !matchesText(epic, query)) continue;
    const id = `epic-${epic.id}`;
    groups.push({ id, epic, label: epic.title, open: open(id, isUnfinished(epic)), tasks: tasks.sort(byStatus) });
  }
  if (outside.length)
    groups.push({ id: "outside", label: "Epic outside this view", open: open("outside", true), tasks: outside.sort(byStatus) });
  if (loose.length) groups.push({ id: "no-epic", label: "No epic", open: open("no-epic", true), tasks: loose.sort(byStatus) });
  return groups;
}

/** Only matching rows on screen, excluding collapsed children and parents shown just for context. */
export function selectableItems(groups: readonly Group[], query: string): Task[] {
  return groups.flatMap(({ epic, open, tasks }) => {
    const rows = open ? tasks : [];
    return epic && matchesText(epic, query) ? [epic, ...rows] : rows;
  });
}
