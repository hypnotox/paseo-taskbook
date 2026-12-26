import { expect, it } from "vitest";
import { epicChoices } from "../client/epic-choices";
import { USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();

it("searches eligible parents in the draft project and retains the current closed epic", async () => {
  const { store, alpha, beta } = await temp.board();
  const create = (title: string, projectId = alpha) => store.create({ title, projectId, kind: "epic" }, USER);
  const current = await store.create({ title: "Previous", projectId: alpha, kind: "epic", status: "done" }, USER);
  const next = await create("Release checks");
  const self = await create("Changing to task");
  const archived = { ...(await create("Old checks")), archivedAt: current.updatedAt };
  const items = [next, archived, current, self, await create("Other", beta), await store.create({ title: "Task", projectId: alpha }, USER)];
  const projects = await store.projects();
  const choices = epicChoices(projects, items, alpha, self.id, current.id, "");
  expect(choices).toEqual([current, next]);
  expect(epicChoices(projects, items, alpha, self.id, null, "")).toEqual([next]);
  expect(epicChoices(projects, items, alpha, self.id, current.id, "CHECKS")).toEqual([next]);
  expect(epicChoices(projects, items, alpha, self.id, current.id, current.key)).toEqual([current]);
});
