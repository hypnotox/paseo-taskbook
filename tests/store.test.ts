import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskStore } from "../server/store.ts";
import { DEFAULT_GLOBAL_KEY, GLOBAL_BOARD, USER } from "../shared/tasks.ts";

let dir: string;
let stores: TaskStore[];

function files() {
  return {
    database: join(dir, "taskbook.db"),
    backups: join(dir, "backups"),
    attachments: join(dir, "attachments"),
  };
}

function open(): TaskStore {
  const store = new TaskStore(files(), (err) => {
    throw err;
  });
  stores.push(store);
  return store;
}

const nameOf = async (projectId: string) => `project ${projectId}`;

function userVersion(): number {
  const db = new DatabaseSync(files().database);
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.user_version);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "taskbook-test-"));
  stores = [];
});

afterEach(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a new database", () => {
  it("starts with only the global board and the latest schema", async () => {
    const store = open();
    expect(await store.boards()).toEqual({ [GLOBAL_BOARD]: { key: DEFAULT_GLOBAL_KEY, formerKeys: [], next: 1, nextNote: 1 } });
    const version = userVersion();
    expect(version).toBeGreaterThan(0);
    store.close();

    // Opening it again keeps the schema and the data.
    const again = open();
    expect(Object.keys(await again.boards())).toEqual([GLOBAL_BOARD]);
    expect(userVersion()).toBe(version);
  });

  it("is refused by a plugin older than its schema", async () => {
    const store = open();
    await store.boards();
    store.close();
    const db = new DatabaseSync(files().database);
    db.exec(`PRAGMA user_version = ${userVersion() + 1}`);
    db.close();

    await expect(open().boards()).rejects.toThrow(/newer than this plugin's/);
  });
});

describe("renaming a board key", () => {
  it("keeps the old key reserved and finding the board's items", async () => {
    const store = open();
    const task = await store.create({ title: "First", projectId: "prj_a" }, nameOf, USER);
    const oldKey = task.key.split("-")[0] ?? "";

    const renamed = await store.setBoardKey("prj_a", "NEW");
    expect(renamed.key).toBe("NEW");
    expect(renamed.formerKeys).toEqual([oldKey]);
    expect((await store.resolve(`NEW-${task.number}`))?.id).toBe(task.id);
    expect((await store.resolve(task.key))?.id).toBe(task.id);

    const back = await store.setBoardKey("prj_a", oldKey);
    expect(back.key).toBe(oldKey);
    expect(back.formerKeys).toEqual(["NEW"]);
  });

  it("refuses a key another board uses", async () => {
    const store = open();
    await store.create({ title: "A", projectId: "prj_a" }, nameOf, USER);
    await store.create({ title: "B", projectId: "prj_b" }, nameOf, USER);
    const { prj_a: board } = await store.boards();
    await expect(store.setBoardKey("prj_b", board?.key ?? "")).rejects.toThrow(/already used by another board/);
  });
});
