import type { Task } from "../shared/tasks";

/**
 * What became of the item a panel on the board has open, judged by the pushed board, which holds no
 * archived items:
 *
 * - `left`: it was opened from the board and is no longer on it. It was archived or deleted, or its
 *   project was archived; the daemon says which.
 * - `returned`: it was opened archived and is on the board again, so it was restored. The panel
 *   takes the board's copy, so that the item leaving the board again counts as `left`.
 * - `same`: neither. Before the board has arrived (`ready` false) no item counts as having left.
 */
export function openItemFate(open: Pick<Task, "archivedAt">, onBoard: boolean, ready: boolean): "same" | "left" | "returned" {
  if (onBoard) return open.archivedAt === null ? "same" : "returned";
  return open.archivedAt === null && ready ? "left" : "same";
}
