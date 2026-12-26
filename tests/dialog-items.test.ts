import { describe, expect, it } from "vitest";
import { effectiveAccessIn, listedProjects } from "../client/access";
import { dialogItems } from "../client/dialog-items";
import { OWN_ONLY, projectOfPaseo, reachableDefault } from "../shared/projects.ts";
import { USER } from "../shared/tasks.ts";
import { link, paseoId, tempStores } from "./helpers.ts";

const temp = tempStores();

describe("session dialog", () => {
  it("shows a new workspace its associated boards without inheriting session overrides or sibling tasks", async () => {
    const { store, alpha, beta, inbox } = await temp.board();
    await link(store, inbox, "prj_a");
    await link(store, inbox, "prj_b");
    await store.setDefaultBoard(paseoId("prj_a"), inbox);
    for (const projectId of [alpha, beta, inbox]) await store.create({ projectId, title: "Find me" }, USER);
    const { projects, tasks } = await store.snapshot();
    const own = projectOfPaseo(projects, paseoId("prj_a"));
    const access = effectiveAccessIn({ a1: OWN_ONLY }, undefined, own, projects);
    const listed = listedProjects(access, own, projects);
    expect(dialogItems(tasks, undefined, listed, "Find").groups.map(({ project }) => project.id)).toEqual([alpha, inbox]);
    expect(reachableDefault(access, own, projects)?.id).toBe(inbox);
  });

  it("keeps assigned work distinct from listed projects and orders each project by urgency", async () => {
    const { store, alpha, beta, gamma } = await temp.board();
    const assigned = await store.create({ projectId: alpha, title: "Assigned" }, USER);
    const note = await store.create({ projectId: gamma, title: "Remember", kind: "note" }, USER);
    for (const item of [assigned, note]) await store.assign(item.id, { agentId: "a1", title: null }, false, USER);
    const todo = await store.create({ projectId: alpha, title: "Next", status: "todo" }, USER);
    const review = await store.create({ projectId: alpha, title: "Check", status: "review", kind: "epic" }, USER);
    const other = await store.create({ projectId: beta, title: "Later" }, USER);
    await store.create({ projectId: gamma, title: "Unlisted" }, USER);
    await store.create({ projectId: alpha, title: "Idea", kind: "note" }, USER);
    await store.create({ projectId: alpha, title: "Done", status: "done" }, USER);
    const { projects, tasks } = await store.snapshot();
    const listed = [...projects.filter((p) => p.id === beta), ...projects.filter((p) => p.id === alpha)];
    const result = dialogItems(tasks, "a1", listed, "");
    expect(result.assigned.map((item) => item.id)).toEqual([note.id, assigned.id]);
    expect(result.groups.map(({ items }) => items.map((item) => item.id))).toEqual([[other.id], [review.id, todo.id]]);
  });

  it("searches only the listed work and this session's assignments, even without a linked project", async () => {
    const { store, alpha, beta } = await temp.board();
    const assigned = await store.create({ projectId: beta, title: "Login", description: "Timeout" }, USER);
    await store.assign(assigned.id, { agentId: "a1", title: null }, false, USER);
    await store.create({ projectId: beta, title: "Login timeout" }, USER);
    const match = await store.create({ projectId: alpha, title: "Login timeout" }, USER);
    await store.create({ projectId: alpha, title: "Login" }, USER);
    const { projects, tasks } = await store.snapshot();
    const listed = projects.filter((p) => p.id === alpha);
    const result = dialogItems(tasks, "a1", listed, "TIMEOUT login");
    expect(result.assigned.map((item) => item.id)).toEqual([assigned.id]);
    expect(result.groups.flatMap(({ items }) => items)).toEqual([match]);
    expect(dialogItems(tasks, "a1", [], "login").assigned).toEqual(result.assigned);
    expect(dialogItems(tasks, "a1", listed, "missing")).toEqual({ assigned: [], groups: [] });
    expect(dialogItems(tasks, undefined, listed, match.key).groups.flatMap(({ items }) => items)).toEqual([match]);
  });
});
