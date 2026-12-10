import { type Task, type TaskEvent, isFinal } from "../shared/tasks.js";

/** How often the plugin looks for items to archive, besides when it starts and when the setting changes. */
export const ARCHIVE_CHECK_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Since when the item has sat on the board in its current status: the latest event that set that
 * status or brought the item back from the archive (an undone archiving restarts the wait). Falls
 * back to `updatedAt` for an item whose history has neither, such as one created already done or
 * imported from an early version's tasks.json.
 */
export function finalSince(item: Pick<Task, "status" | "updatedAt">, events: readonly TaskEvent[]): string {
  const newestFirst = [...events].sort((a, b) => b.id - a.id);
  const entered = newestFirst.find(
    ({ changes }) => changes.status?.new === item.status || (changes.archivedAt !== undefined && changes.archivedAt.new === null),
  );
  return entered?.at ?? item.updatedAt;
}

/** True when the item is on the board in a final status that has not changed for `days` days; never for 0. */
export function archiveDue(item: Task, events: readonly TaskEvent[], now: Date, days: number): boolean {
  if (days <= 0 || item.archivedAt !== null || !isFinal(item)) return false;
  return now.getTime() - Date.parse(finalSince(item, events)) >= days * DAY_MS;
}
