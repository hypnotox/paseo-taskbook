import { expect, it } from "vitest";
import { boardGroups, selectableItems } from "../client/board-list";
import { USER } from "../shared/tasks.ts";
import { link, tempStores } from "./helpers.ts";

const temp = tempStores();

it("reveals completed key matches and restores the user's collapsed groups when cleared", async () => {
  const { store, alpha: projectId } = await temp.board();
  const closed = await store.create({ title: "Export", projectId, status: "done" }, USER);
  const review = await store.create({ title: "Report", projectId, status: "review" }, USER);
  const note = await store.create({ title: "Export notes", kind: "note", projectId, status: "processed" }, USER);
  const toggled = new Set(["review"]);
  const groups = (q: string) => boardGroups([closed, review, note], "status", q, toggled);
  expect(groups(closed.key)).toMatchObject([{ open: true, tasks: [closed] }]);
  expect(groups("Report")).toMatchObject([{ open: true, tasks: [review] }]);
  expect(groups("   ")).toMatchObject([
    { open: false, tasks: [review] },
    { open: false, tasks: [closed] },
  ]);
  expect(groups("absent")).toEqual([]);
  expect(boardGroups([note, closed], "notes", "export", toggled)).toMatchObject([{ open: true, tasks: [note] }]);
});
it("reveals a matching child under its closed epic and keeps orphans discoverable", async () => {
  const { store, alpha: projectId } = await temp.board();
  const epic = await store.create({ title: "Shipping", projectId, kind: "epic", status: "done" }, USER);
  const child = await store.create({ title: "Label", projectId, parentId: epic.id }, USER);
  const other = await store.create({ title: "Track", projectId, parentId: epic.id }, USER);
  const tasks = [epic, child, other];
  const selectable = (query: string) => selectableItems(boardGroups(tasks, "epic", query, new Set()), query);
  expect(selectable("label")).toEqual([child]);
  expect(selectable("")).toEqual([epic]);
  expect(selectableItems(boardGroups(tasks, "status", "", new Set()), "")).toEqual([child, other]);
  expect(boardGroups(tasks, "epic", "label", new Set())).toMatchObject([{ epic, open: true, tasks: [child] }]);
  expect(boardGroups(tasks, "epic", "", new Set())).toMatchObject([{ epic, open: false, tasks: [child, other] }]);
  expect(boardGroups([child], "epic", "label", new Set())).toMatchObject([{ open: true, tasks: [child] }]);
});

it("keeps a project task visible on its own and under its meta epic when combined", async () => {
  const { store, alpha, inbox } = await temp.board();
  await link(store, inbox, "prj_a");
  const epic = await store.create({ title: "Launch", kind: "epic", projectId: inbox }, USER);
  const child = await store.create({ title: "Publish", parentId: epic.id, projectId: alpha }, USER);
  const loose = await store.create({ title: "Test", projectId: alpha }, USER);
  const note = await store.create({ title: "Checklist", kind: "note", projectId: alpha }, USER);
  const own = boardGroups([child, loose], "epic", "", new Set());
  expect(own).toMatchObject([
    { label: "Epic outside this view", open: true, tasks: [child] },
    { label: "No epic", tasks: [loose] },
  ]);
  const items = [epic, child, loose, note];
  const groups = boardGroups(items, "epic", "", new Set());
  expect(selectableItems(groups, "")).toEqual([epic, child, loose]);
  const matches = boardGroups(items, "epic", child.key, new Set());
  expect(matches).toMatchObject([{ epic, tasks: [child] }]);
  expect(selectableItems(matches, child.key)).toEqual([child]);
  expect(selectableItems(boardGroups(items, "notes", "", new Set()), "")).toEqual([note]);
});
