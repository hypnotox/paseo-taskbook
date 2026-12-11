import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { backupDaily } from "../server/backups.ts";
import { USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();

/** Noon on the given day of December 2026, local time. */
const day = (date: number) => new Date(2026, 11, date, 12);

describe("daily backups", () => {
  it("are made when the store opens", async () => {
    const store = temp.open();
    await store.projects();
    expect(readdirSync(temp.files.backups)).toHaveLength(1);
  });

  it("make one copy per day and keep the newest 7", async () => {
    const { store, inbox } = await temp.board();
    await store.create({ title: "kept in the copy", projectId: inbox }, USER);
    const db = new DatabaseSync(temp.files.database);
    try {
      const dir = join(temp.dir, "daily");
      expect(backupDaily(db, dir, day(1), 7)).toBe(join(dir, "taskbook-2026-12-01.db"));
      expect(backupDaily(db, dir, new Date(2026, 11, 1, 23), 7)).toBeNull();
      for (let date = 2; date <= 9; date++) backupDaily(db, dir, day(date), 7);
      expect(readdirSync(dir).sort()).toEqual([3, 4, 5, 6, 7, 8, 9].map((date) => `taskbook-2026-12-0${date}.db`));

      const copy = new DatabaseSync(join(dir, "taskbook-2026-12-09.db"), { readOnly: true });
      try {
        expect(copy.prepare("SELECT title FROM items").all()).toEqual([{ title: "kept in the copy" }]);
      } finally {
        copy.close();
      }
    } finally {
      db.close();
    }
  });

  it("writes via a partial file so a failed or interrupted copy does not block the day's backup", async () => {
    const { store, inbox } = await temp.board();
    await store.create({ title: "kept in retry", projectId: inbox }, USER);
    const dir = join(temp.dir, "interrupted");
    const target = join(dir, "taskbook-2026-12-01.db");
    const partial = `${target}.partial`;
    mkdirSync(dir, { recursive: true });
    // A process killed halfway can leave a partial file behind.
    writeFileSync(partial, "");

    const db = new DatabaseSync(temp.files.database);
    try {
      // A failing VACUUM INTO must not leave a target or partial file behind.
      db.exec("BEGIN");
      expect(() => backupDaily(db, dir, day(1), 7)).toThrow();
      expect(existsSync(target)).toBe(false);
      expect(existsSync(partial)).toBe(false);
      db.exec("ROLLBACK");

      // A leftover partial from a hard-killed copy is replaced and renamed into place.
      writeFileSync(partial, "");
      expect(backupDaily(db, dir, day(1), 7)).toBe(target);
      expect(readdirSync(dir)).toEqual(["taskbook-2026-12-01.db"]);
      const copy = new DatabaseSync(target, { readOnly: true });
      try {
        expect(copy.prepare("SELECT title FROM items").all()).toEqual([{ title: "kept in retry" }]);
      } finally {
        copy.close();
      }
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  });
});
