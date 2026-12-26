import { PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import type { TaskStore } from "../server/store.ts";
import { searchAttachments } from "../shared/attach.ts";
import { attachedTicket, ticketPrompt, USER } from "../shared/tasks.ts";
import { paseoId, tempStores } from "./helpers.ts";

const temp = tempStores();

async function search(store: TaskStore, query: string): Promise<string[]> {
  const payload = searchAttachments(await store.snapshot(), query);
  PluginAttachmentSearchPayloadSchema.parse(payload);
  return payload.items.map((item) => item.id);
}

/** A store whose project `AX` has `count` tasks, AX-1 the oldest. */
async function board(count: number): Promise<TaskStore> {
  const { store, alpha } = await temp.board();
  for (let n = 1; n <= count; n++) await store.create({ title: `task ${n}`, projectId: alpha }, USER);
  await store.setProjectKey(alpha, "AX");
  return store;
}

describe("attaching items: the search", () => {
  it("offers unfinished work and open notes only, also when asked by key", async () => {
    const { store, alpha, inbox } = await temp.board();
    const make = (title: string, kind: "task" | "epic" | "note", status: Parameters<TaskStore["create"]>[0]["status"]) =>
      store.create({ title, kind, status, projectId: alpha }, USER);
    await make("review", "task", "review");
    await make("epic", "epic", "todo");
    await make("open note", "note", "open");
    await store.create({ title: "elsewhere", projectId: inbox }, USER);
    for (const [title, kind, status] of [
      ["done", "task", "done"],
      ["cancelled", "task", "cancelled"],
      ["processed", "note", "processed"],
      ["discarded", "note", "discarded"],
    ] as const) {
      await make(title, kind, status);
    }
    await store.create({ title: "archived", status: "done", projectId: alpha }, USER);
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);

    expect((await search(store, "")).sort()).toEqual(["ALP-1", "ALP-2", "ALP-n1", "T-1"]);
    for (const key of ["ALP-3", "ALP-4", "ALP-n2", "ALP-n3", "ALP-5"]) expect(await search(store, key)).toEqual([]);
  });

  it("ranks the exact key, then keys starting with the query, newest first, ignoring case and a leading #", async () => {
    const store = await board(17);
    const expected = ["AX-1", "AX-17", "AX-16", "AX-15", "AX-14", "AX-13", "AX-12", "AX-11", "AX-10"];
    expect(await search(store, "AX-1")).toEqual(expected);
    expect(await search(store, "#ax-1")).toEqual(expected);
  });

  it("ranks a former key's exact match before a newer text match, and a title before a newer description", async () => {
    const { store, alpha, beta } = await temp.board();
    const moved = await store.create({ title: "moved", projectId: beta }, USER);
    await store.update(moved.id, { projectId: alpha }, USER);
    await store.create({ title: "about BET-1", projectId: alpha }, USER);
    expect(await search(store, "BET-1")).toEqual(["ALP-1", "ALP-2"]);

    await store.create({ title: "red apple", projectId: alpha }, USER);
    await store.create({ title: "fruit", description: "a red apple", projectId: alpha }, USER);
    expect(await search(store, "apple red")).toEqual(["ALP-3", "ALP-4"]);
    expect(await search(store, "apple green")).toEqual([]);
  });

  it("gives the 30 most recently changed items for an empty query, and at most 30 for any", async () => {
    const store = await board(32);
    const recent = await search(store, "");
    expect(recent).toHaveLength(30);
    expect(recent[0]).toBe("AX-32");
    expect(await search(store, "task")).toHaveLength(30);
  });

  it("describes an item with its key, kind, status, project, epic and link", async () => {
    const { store, alpha } = await temp.board();
    const epic = await store.create({ title: "the epic", kind: "epic", projectId: alpha }, USER);
    await store.create({ title: "child", projectId: alpha, parentId: epic.id }, USER);
    const [item] = searchAttachments(await store.snapshot(), "ALP-2").items;
    expect(item).toMatchObject({
      id: "ALP-2",
      identifier: "ALP-2",
      title: "child",
      subtitle: "Task · Backlog · alpha · Epic ALP-1",
      url: "paseo://taskbook/ALP-2",
      resourceType: "task",
    });
    expect(item?.text).toContain("Epic: ALP-1 (the epic)");
  });

  it("names an archived epic", async () => {
    const { store, inbox } = await temp.board();
    const epic = await store.create({ title: "old epic", kind: "epic", status: "done", projectId: inbox }, USER);
    await store.create({ title: "child", parentId: epic.id, projectId: inbox }, USER);
    await store.archive(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), 14);
    const [item] = searchAttachments(await store.snapshot(), "T-2").items;
    expect(item?.subtitle).toBe("Task · Backlog · inbox · Epic T-1");
  });
});

describe("tickets", () => {
  it("tell an agent to run a task or an epic and to ingest a note", async () => {
    const { store, inbox } = await temp.board();
    const task = await store.create({ title: "work", description: "do it", projectId: inbox }, USER);
    const note = await store.create({ title: "idea", kind: "note", projectId: inbox }, USER);
    await store.attachFile(task.id, import.meta.filename, "spec.ts", USER);
    const withFile = (await store.get(task.id)) ?? task;

    const run = attachedTicket(withFile);
    expect(run).toContain("Task · Backlog · Project: inbox");
    expect(run).toContain("The user attached ticket T-1 from their Paseo task board to this message, to run it.");
    expect(run).toContain('task_update T-1 with assign "me" and status in_progress');
    // Every refusal stops the work, not only another session's hold.
    expect(run).toContain(
      "If the update is refused (another session holds the item, it is outside this session's access, or it is archived)",
    );
    expect(run).toContain("do not take it over or work on it");
    expect(run).toContain("If the user's message says otherwise");
    expect(run).toContain("Attached files (task_read T-1 gives their paths");
    expect(run).toContain("## Run it");

    const ingest = attachedTicket(note);
    expect(ingest).toContain("to ingest it.");
    expect(ingest).toContain('assign "me"; leave its status open');
    expect(ingest).toContain("Do not implement anything.");
    expect(ingest).toContain("set T-n1 to processed with task_update, passing their keys in produced");
    expect(ingest).toContain("set it to discarded once the user agrees");

    const prompt = ticketPrompt(withFile, "  only the tests  ");
    expect(prompt).toContain("You are now assigned ticket T-1 from the user's Paseo task board; it is set to In progress.");
    expect(prompt).toContain("## From the user\nonly the tests");
    expect(prompt).toContain("## Run it");
    expect(ticketPrompt(note, "")).toContain("## Ingest it");
    // A /ptask that added the item's project to the session's access says so, once.
    const widened = ticketPrompt(withFile, "", null, { name: "inbox", key: "T" });
    expect(widened).toContain(
      "\nThe user's /ptask added the project inbox (T) to this session's access, so your task_* tools reach it now.\n",
    );
    expect(prompt).not.toContain("access");
  });
});

it("includes only the cross-board epic key in tickets whose recipient may lack access", async () => {
  const { store, alpha, inbox } = await temp.board();
  await store.linkProjectReleasing(inbox, paseoId("prj_a"), { places: new Map(), actor: USER });
  const epic = await store.create({ title: "Private roadmap", kind: "epic", projectId: inbox }, USER);
  const task = await store.create({ title: "Work", projectId: alpha, parentId: epic.id }, USER);
  for (const text of [ticketPrompt(task, "", epic), attachedTicket(task, epic)]) {
    expect(text).toContain(epic.key);
    expect(text).not.toContain(epic.title);
  }
});
