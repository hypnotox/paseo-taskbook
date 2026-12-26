import { type ItemStatus, statusesOf, type Task } from "../shared/tasks";

/** A board tab always uses one workflow, even when tasks and epics are selected together. */
export function moveOptions(items: readonly Pick<Task, "kind" | "status">[]): ItemStatus[] {
  const first = items[0];
  return first ? statusesOf(first.kind).filter((status) => items.some((item) => item.status !== status)) : [];
}

interface Size {
  width: number;
  height: number;
}
interface Anchor extends Size {
  x: number;
  y: number;
}

export const OPTION_HEIGHT = 44;

/** Align the right edges and prefer opening down. A short window gets a scrolling menu. */
export function menuPosition(anchor: Anchor, screen: Size, count: number) {
  const margin = 8;
  const width = Math.min(172, screen.width - 2 * margin);
  const left = Math.max(margin, Math.min(anchor.x + anchor.width - width, screen.width - width - margin));
  const top = anchor.y + anchor.height;
  const above = anchor.y - margin;
  const below = screen.height - top - margin;
  const fitsBelow = below >= count * OPTION_HEIGHT + 10;
  return fitsBelow || below >= above
    ? { left, width, top, maxHeight: below }
    : { left, width, bottom: screen.height - anchor.y, maxHeight: above };
}
