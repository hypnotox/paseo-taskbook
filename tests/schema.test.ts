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

  it("keeps shared boards as defaults for each folder and preserves held work for custom sessions", () => {
    const db = databaseAt(9);
    db.exec(`
      INSERT INTO boards(id,name,key) VALUES ('s','Shared','S'),('p','Project','P'),('m','Empty','M');
      INSERT INTO board_links(paseo_project_id,board_id) VALUES ('a','s'),('b','s'),('c','p');
      INSERT INTO session_grants(agent_id,mode,set_at) VALUES ('agent','custom','now'),('other','custom','now');
      INSERT INTO items(board_id,number,title,status,assignee_agent_id,created_at,updated_at) VALUES ('s',1,'Keep','todo','agent','now','now'),
        ('s',2,'Also keep','todo','pending','now','now'),('s',3,'Follow defaults','todo','ordinary','now','now');
      INSERT INTO session_added_projects(agent_id,board_id) VALUES ('pending','p');
    `);
    migrate(db);
    expect(db.prepare("SELECT key, kind FROM boards ORDER BY key").all()).toEqual([
      { key: "M", kind: "meta" },
      { key: "P", kind: "project" },
      { key: "S", kind: "meta" },
    ]);
    expect(db.prepare("SELECT paseo_project_id FROM board_links WHERE is_default=1 ORDER BY 1").all()).toEqual([
      { paseo_project_id: "a" },
      { paseo_project_id: "b" },
    ]);
    expect(db.prepare("SELECT * FROM session_added_projects ORDER BY agent_id,board_id").all()).toEqual([
      { agent_id: "agent", board_id: "s" },
      { agent_id: "pending", board_id: "p" },
      { agent_id: "pending", board_id: "s" },
    ]);
    expect(db.prepare("SELECT * FROM session_grants WHERE agent_id='pending'").get()).toBeUndefined();
    db.close();
  });

  it("leaves an up-to-date database as it is", () => {
    const db = databaseAt(MIGRATIONS.length);
    const before = schemaOf(db);
    migrate(db);
    expect(schemaOf(db)).toEqual(before);
  });
});
