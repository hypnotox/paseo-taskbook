import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../server/schema.ts";

function userVersion(db: DatabaseSync): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}

function schemaOf(db: DatabaseSync): unknown[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
}

/** A database the way a plugin that knew only the first `count` migrations left it. */
function databaseAt(count: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const step of MIGRATIONS.slice(0, count)) step(db);
  db.exec(`PRAGMA user_version = ${count}`);
  return db;
}

describe("migrate", () => {
  const fresh = databaseAt(0);
  migrate(fresh);
  const latest = schemaOf(fresh);

  it("brings a new database to the latest version", () => {
    expect(userVersion(fresh)).toBe(MIGRATIONS.length);
  });

  it("runs only the missing migrations on a database from an older version", () => {
    for (let count = 1; count < MIGRATIONS.length; count++) {
      const db = databaseAt(count);
      migrate(db);
      expect(userVersion(db)).toBe(MIGRATIONS.length);
      expect(schemaOf(db)).toEqual(latest);
    }
  });

  it("leaves an up-to-date database as it is", () => {
    const db = databaseAt(MIGRATIONS.length);
    const before = schemaOf(db);
    migrate(db);
    expect(schemaOf(db)).toEqual(before);
  });
});
