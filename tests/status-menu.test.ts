import { expect, it } from "vitest";
import { menuPosition, moveOptions } from "../client/status-menu";

it("offers only destinations that change at least one selected item", () => {
  expect(moveOptions([])).toEqual([]);
  expect(moveOptions([{ kind: "note", status: "open" }])).toEqual(["processed", "discarded"]);
  expect(moveOptions([{ kind: "epic", status: "review" }])).not.toContain("review");
  expect(
    moveOptions([
      { kind: "task", status: "done" },
      { kind: "epic", status: "review" },
    ]),
  ).toEqual(["backlog", "todo", "in_progress", "review", "done", "cancelled"]);
});

it("places the menu beside the trigger edge with space and keeps it within the window", () => {
  const screen = { width: 390, height: 600 };
  const top = menuPosition({ x: 8, y: 30, width: 80, height: 44 }, screen, 5);
  expect(top.top).toBeGreaterThanOrEqual(74);
  expect(top.left).toBeGreaterThanOrEqual(0);
  const low = menuPosition({ x: 305, y: 540, width: 80, height: 44 }, screen, 5);
  expect(low.bottom).toBeGreaterThanOrEqual(60);
  expect(low.left + low.width).toBeLessThanOrEqual(screen.width);
  const small = menuPosition({ x: 0, y: 110, width: 80, height: 44 }, { width: 150, height: 280 }, 6);
  expect(small.left + small.width).toBeLessThanOrEqual(150);
  expect(small.maxHeight).toBeLessThanOrEqual(126);
});
