import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate, schemaVersion } from "../server/schema.ts";
import { TaskStore } from "../server/store.ts";
import type { Project } from "../shared/projects.ts";
import { describeEvent, USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();

/** The schema version before task projects: boards were Paseo projects, plus `global`. */
const BEFORE = 4;
const VERSIONS = [1, 2, 3, 4] as const;
type Global = "with items" | "empty" | "only former places";

/** Item ids of the old database, by what the tests call them. */
const ITEM = { first: 1, second: 2, note: 3, shared: 4, twin: 5, unnamed: 6, reserved: 7, moved: 8, fromGlobal: 9, onGlobal: 10 };

/**
 * Writes a database as a plugin that knew only the first `version` migrations left it, with rows
 * inserted by hand in that version's tables:
 *
 * - `prj_a` (`ALP`, formerly `OLD`): two tasks whose stored names differ, the newer one "alpha
 *   renamed"; a note; an item that moved in from `prj_b`; one that moved in from `global`.
 * - `prj_b` (`BET`) and `prj_c` (`GAM`): items that all carry the name "shared".
 * - `prj_d` (`DEL`): an item without a stored name.
 * - `prj_e` (`EVE`): an item whose stored name is the reserved "Current".
 * - `global` (`T`, formerly `G`): as `global` says.
 * - From version 2 on, drafts: of items and of new items, also for `global` and for a board without a row.
 */
function writeOldDatabase(path: string, version: number, global: Global): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    for (const step of MIGRATIONS.slice(0, version)) step(db);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec("BEGIN");

    const board = db.prepare("INSERT INTO boards (id, key, next_task, next_note) VALUES (?, ?, ?, ?)");
    board.run("prj_a", "ALP", 5, 2);
    board.run("prj_b", "BET", 8, 1);
    board.run("prj_c", "GAM", 2, 1);
    board.run("prj_d", "DEL", 2, 1);
    board.run("prj_e", "EVE", 2, 1);
    board.run("global", "T", global === "empty" ? 1 : global === "with items" ? 3 : 2, 1);
    db.exec("INSERT INTO board_former_keys (key, board_id, position) VALUES ('OLD', 'prj_a', 0), ('G', 'global', 0)");

    const item = db.prepare(
      `INSERT INTO items (id, kind, board_id, series, number, title, status, project_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`;
    item.run(ITEM.first, "task", "prj_a", "task", 1, "first", "done", "alpha", day(1), day(1));
    item.run(ITEM.second, "task", "prj_a", "task", 2, "second", "todo", "alpha renamed", day(5), day(5));
    item.run(ITEM.note, "note", "prj_a", "note", 1, "idea", "open", "alpha", day(2), day(2));
    item.run(ITEM.shared, "task", "prj_b", "task", 1, "b", "todo", "shared", day(2), day(2));
    item.run(ITEM.twin, "task", "prj_c", "task", 1, "c", "todo", "Shared", day(2), day(2));
    item.run(ITEM.unnamed, "task", "prj_d", "task", 1, "d", "todo", null, day(2), day(2));
    item.run(ITEM.reserved, "task", "prj_e", "task", 1, "e", "todo", "Current", day(2), day(2));
    // Created on prj_b as BET-7, moved to prj_a; its stored name is the older "alpha".
    item.run(ITEM.moved, "task", "prj_a", "task", 3, "moved", "todo", "alpha", day(3), day(4));
    db.exec(`INSERT INTO item_former_places (item_id, position, board_id, series, number) VALUES (${ITEM.moved}, 0, 'prj_b', 'task', 7)`);

    const event = db.prepare("INSERT INTO events (item_id, at, actor, type, changes) VALUES (?, ?, 'user', ?, ?)");
    event.run(ITEM.first, day(1), "created", "{}");
    event.run(ITEM.first, day(1), "updated", JSON.stringify({ projectName: { old: null, new: "alpha" } }));
    event.run(ITEM.moved, day(3), "created", "{}");
    const move = { projectId: { old: "prj_b", new: "prj_a" }, projectName: { old: "shared", new: "alpha" }, number: { old: 7, new: 3 } };
    event.run(ITEM.moved, day(4), "updated", JSON.stringify(move));

    if (global !== "empty") {
      // Created on the global board as T-1, moved to prj_a.
      item.run(ITEM.fromGlobal, "task", "prj_a", "task", 4, "from global", "todo", "alpha", day(3), day(4));
      db.exec(
        `INSERT INTO item_former_places (item_id, position, board_id, series, number) VALUES (${ITEM.fromGlobal}, 0, 'global', 'task', 1)`,
      );
      const left = { projectId: { old: null, new: "prj_a" }, projectName: { old: null, new: "alpha" }, number: { old: 1, new: 4 } };
      event.run(ITEM.fromGlobal, day(4), "updated", JSON.stringify(left));
    }
    if (global === "with items") item.run(ITEM.onGlobal, "task", "global", "task", 2, "global item", "todo", null, day(3), day(3));

    if (version >= 2) {
      const series = version >= 3;
      const draft = db.prepare(
        `INSERT INTO drafts (item_id, board_id, ${series ? "series, " : ""}fields, base_updated_at, saved_at) VALUES (?, ?, ${series ? "?, " : ""}?, ?, ?)`,
      );
      const put = (itemId: number | null, boardId: string | null, title: string, projectId: string | null) => {
        const fields = JSON.stringify({ title, description: "", status: "todo", projectId });
        const scope = series ? [itemId, boardId, boardId === null ? null : "task"] : [itemId, boardId];
        draft.run(...scope, fields, itemId === null ? null : day(1), day(6));
      };
      put(ITEM.first, null, "typed on first", "prj_a");
      // Being moved to another board in the form.
      put(ITEM.second, null, "typed on second", "prj_b");
      // The form names no project: "Global" was picked.
      put(ITEM.unnamed, null, "typed on unnamed", null);
      // The form names a Paseo project that never got a board.
      put(ITEM.shared, null, "typed on shared", "prj_without_board");
      put(null, "prj_a", "new on alpha", "prj_a");
      put(null, "prj_c", "new on gamma, for nowhere", "prj_without_board");
      put(null, "global", "new on global", null);
      put(null, "prj_without_board", "new on a board without a row", "prj_without_board");
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function schemaOf(db: DatabaseSync): unknown[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
}

const named = (projects: readonly Project[], name: string) => {
  const found = projects.find((project) => project.name === name);
  if (!found) throw new Error(`no project ${name} among ${projects.map((project) => project.name).join(", ")}`);
  return found;
};

/** Every older version with a global board that has items, and the other two states of it at the last one. */
const DATABASES: readonly [number, Global][] = [
  ...VERSIONS.map((version): [number, Global] => [version, "with items"]),
  [BEFORE, "empty"],
  [BEFORE, "only former places"],
];

describe.each(DATABASES)("a database from schema version %i whose global board is %s", (version, global) => {
  // Migrated once and only read by these tests, since every write to the files waits for the disk.
  const files = { dir: "", database: "", backups: "", attachments: "" };
  let store: TaskStore;
  let projects: Project[];
  beforeAll(async () => {
    files.dir = mkdtempSync(join(tmpdir(), "taskbook-migration-test-"));
    files.database = join(files.dir, "taskbook.db");
    files.backups = join(files.dir, "backups");
    files.attachments = join(files.dir, "attachments");
    writeOldDatabase(files.database, version, global);
    store = new TaskStore(files, (err) => {
      throw err;
    });
    projects = await store.projects();
  });
  afterAll(() => {
    // Also after a failed set-up, which leaves no store to close.
    try {
      store.close();
    } finally {
      rmSync(files.dir, { recursive: true, force: true });
    }
  });

  it("turns every board into a project with its own id, its key and counters, and a name", () => {
    const summary = projects.map((project) => [project.name, project.key, project.formerKeys, project.next, project.nextNote]);
    expect(summary).toEqual([
      ["alpha renamed", "ALP", ["OLD"], 5, 2],
      // A reserved name gets the key appended.
      ["Current (EVE)", "EVE", [], 2, 1],
      // Without a stored name, the key.
      ["DEL", "DEL", [], 2, 1],
      ...(global === "empty" ? [] : [["Global", "T", ["G"], global === "with items" ? 3 : 2, 1]]),
      // A name several boards would share, without regard to case, gets each one's key appended.
      ["shared (BET)", "BET", [], 8, 1],
      ["Shared (GAM)", "GAM", [], 2, 1],
    ]);
    const ids = projects.map((project) => project.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^tp_[0-9a-f]{12}$/);
  });

  it("links each former Paseo project's board to that Paseo project under its last stored name, and the global board to none", () => {
    const links = Object.fromEntries(projects.map((project) => [project.key, project.links]));
    // The name is the one the items stored, without a key appended; the root path is not known yet.
    const link = (paseoProjectId: string, name: string | null) => [{ paseoProjectId, name, rootPath: null }];
    expect(links).toEqual({
      ALP: link("prj_a", "alpha renamed"),
      BET: link("prj_b", "shared"),
      GAM: link("prj_c", "Shared"),
      DEL: link("prj_d", null),
      EVE: link("prj_e", "Current"),
      ...(global === "empty" ? {} : { T: [] }),
    });
  });

  it("keeps every key resolving to the same item", async () => {
    const keys: Record<string, number | null> = {
      "ALP-1": ITEM.first,
      "OLD-1": ITEM.first,
      "ALP-2": ITEM.second,
      "ALP-n1": ITEM.note,
      "OLD-n1": ITEM.note,
      "BET-1": ITEM.shared,
      "GAM-1": ITEM.twin,
      "DEL-1": ITEM.unnamed,
      "EVE-1": ITEM.reserved,
      "ALP-3": ITEM.moved,
      "BET-7": ITEM.moved,
      "T-1": global === "empty" ? null : ITEM.fromGlobal,
      "G-1": global === "empty" ? null : ITEM.fromGlobal,
      "ALP-4": global === "empty" ? null : ITEM.fromGlobal,
      "T-2": global === "with items" ? ITEM.onGlobal : null,
    };
    for (const [key, id] of Object.entries(keys)) expect([key, (await store.resolve(key))?.id ?? null]).toEqual([key, id]);
  });

  it("gives every item its project and that project's name", async () => {
    for (const item of await store.list()) {
      const own = projects.find((project) => project.id === item.projectId);
      expect([item.key, item.projectName]).toEqual([item.key, own?.name]);
    }
    expect((await store.get(ITEM.moved))?.formerPlaces).toEqual([{ projectId: named(projects, "shared (BET)").id, number: 7 }]);
    if (global !== "empty") expect((await store.get(ITEM.fromGlobal))?.formerKeys).toEqual(["T-1"]);
    if (global === "with items") expect((await store.get(ITEM.onGlobal))?.projectName).toBe("Global");
  });

  it("keeps history readable, with the board ids and names the events recorded", async () => {
    const [move, created] = await store.history(ITEM.moved);
    expect(created?.type).toBe("created");
    expect(move?.changes.projectId).toEqual({ old: "prj_b", new: "prj_a" });
    expect(move && describeEvent(move, () => null)).toBe("moved from shared to alpha");
    const [renamed] = await store.history(ITEM.first);
    expect(renamed && describeEvent(renamed, () => null)).toBe("project name none → alpha");
    if (global !== "empty") {
      const [left] = await store.history(ITEM.fromGlobal);
      expect(left?.changes.projectId).toEqual({ old: null, new: "prj_a" });
      expect(left && describeEvent(left, () => null)).toBe("moved from Global to alpha");
    }
  });

  it.skipIf(version < 2)("moves drafts to the new ids and drops those of boards that are gone", async () => {
    const alpha = named(projects, "alpha renamed");
    const beta = named(projects, "shared (BET)");
    const gamma = named(projects, "Shared (GAM)");

    const draftOf = async (taskId: number) => (await store.draft({ taskId }))?.fields;
    expect(await draftOf(ITEM.first)).toMatchObject({ title: "typed on first", projectId: alpha.id });
    expect(await draftOf(ITEM.second)).toMatchObject({ title: "typed on second", projectId: beta.id });
    // No project, or one that is no project: the item's own.
    expect(await draftOf(ITEM.unnamed)).toMatchObject({ title: "typed on unnamed", projectId: named(projects, "DEL").id });
    expect(await draftOf(ITEM.shared)).toMatchObject({ title: "typed on shared", projectId: beta.id });

    const newOn = async (project: Project) => (await store.draft({ projectId: project.id, series: "task" }))?.fields;
    expect(await newOn(alpha)).toMatchObject({ title: "new on alpha", projectId: alpha.id });
    expect(await newOn(gamma)).toMatchObject({ title: "new on gamma, for nowhere", projectId: gamma.id });
    if (global !== "empty") {
      const globalProject = named(projects, "Global");
      expect(await newOn(globalProject)).toMatchObject({ title: "new on global", projectId: globalProject.id });
    }
    // The drafts of the removed global board and of the board without a row are gone.
    const db = new DatabaseSync(files.database, { readOnly: true });
    try {
      expect(db.prepare("SELECT count(*) AS n FROM drafts").get()?.n).toBe(global === "empty" ? 6 : 7);
    } finally {
      db.close();
    }
  });

  it("copies the database first, as it was", () => {
    const copy = new DatabaseSync(join(files.backups, `taskbook-schema-${version}.db`), { readOnly: true });
    try {
      expect(copy.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
      expect(copy.prepare("SELECT id FROM boards WHERE key = 'ALP'").get()?.id).toBe("prj_a");
      expect(copy.prepare("SELECT project_name FROM items WHERE id = ?").get(ITEM.second)?.project_name).toBe("alpha renamed");
    } finally {
      copy.close();
    }
  });

  it("ends with the schema of a new database and no broken reference", () => {
    const fresh = new DatabaseSync(":memory:");
    migrate(fresh);
    const db = new DatabaseSync(files.database, { readOnly: true });
    try {
      expect(schemaOf(db)).toEqual(schemaOf(fresh));
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe.each(VERSIONS)("a migrated database from schema version %i", (version) => {
  it("stays in use: new items number on, a migrated draft saves, the archive runs", async () => {
    writeOldDatabase(temp.files.database, version, "with items");
    const store = temp.open();
    const alpha = named(await store.projects(), "alpha renamed");
    expect((await store.create({ title: "new", projectId: alpha.id }, USER)).key).toBe("ALP-5");
    expect((await store.create({ title: "new", kind: "note", projectId: alpha.id }, USER)).key).toBe("ALP-n2");

    if (version >= 2) {
      const draft = await store.draft({ taskId: ITEM.second });
      const saved = await store.update(ITEM.second, draft?.fields ?? {}, USER);
      // The draft was moving the item to the board that is now "shared (BET)".
      expect([saved.title, saved.key, saved.projectName]).toEqual(["typed on second", "BET-8", "shared (BET)"]);
    }

    const archived = await store.archive(new Date("2026-03-01T00:00:00.000Z"), 14);
    expect(archived.map((item) => item.id)).toEqual([ITEM.first]);
    expect((await store.resolve("OLD-1"))?.archivedAt).toBe("2026-03-01T00:00:00.000Z");
  });
});

describe("a database from before projects could be archived", () => {
  it("opens with every project on the board, its items and links as they were", async () => {
    const db = new DatabaseSync(temp.files.database);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      for (const step of MIGRATIONS.slice(0, 5)) step(db);
      db.exec("PRAGMA user_version = 5");
      db.exec(`
        INSERT INTO boards (id, name, key, next_task) VALUES ('tp_shop', 'shop', 'SHOP', 2);
        INSERT INTO board_links (paseo_project_id, board_id) VALUES ('prj_a', 'tp_shop');
        INSERT INTO items (board_id, number, title, status, created_at, updated_at)
          VALUES ('tp_shop', 1, 'kept', 'todo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      `);
    } finally {
      db.close();
    }
    const store = temp.open();
    const [shop] = await store.projects();
    expect(shop).toMatchObject({ name: "shop", key: "SHOP", archivedAt: null, links: [{ paseoProjectId: "prj_a" }] });
    expect((await store.snapshot()).tasks.map((item) => item.key)).toEqual(["SHOP-1"]);
    expect(schemaVersion(temp.sqlite())).toBe(MIGRATIONS.length);
    // The copy made before the upgrade holds the schema it had.
    expect(readdirSync(temp.files.backups).filter((name) => name.startsWith("taskbook-schema-"))).toEqual(["taskbook-schema-5.db"]);
  });
});

describe("the migration to task projects", () => {
  it("is the one after the last schema with boards as Paseo projects", () => {
    const db = new DatabaseSync(":memory:");
    const hasLinks = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'board_links'").get() !== undefined;
    try {
      for (const step of MIGRATIONS.slice(0, BEFORE)) step(db);
      expect(hasLinks()).toBe(false);
      MIGRATIONS[BEFORE]?.(db);
      expect(hasLinks()).toBe(true);
    } finally {
      db.close();
    }
  });

  it("appends the key again when a name with a key appended meets another board's name", async () => {
    const db = new DatabaseSync(temp.files.database);
    for (const step of MIGRATIONS.slice(0, BEFORE)) step(db);
    db.exec(`PRAGMA user_version = ${BEFORE}`);
    db.exec("INSERT INTO boards (id, key) VALUES ('prj_a', 'ONE'), ('prj_b', 'TWO'), ('prj_c', 'SIX')");
    const item = db.prepare(
      "INSERT INTO items (board_id, number, title, status, project_name, created_at, updated_at) VALUES (?, 1, 'x', 'todo', ?, 't', 't')",
    );
    item.run("prj_a", "web");
    item.run("prj_b", "Web");
    item.run("prj_c", "web (one)");
    db.close();

    const names = (await temp.open().projects()).map((project) => project.name).sort();
    expect(names).toEqual(["Web (TWO)", "web (ONE) (ONE)", "web (one) (SIX)"]);
  });

  it("appends the key to each reserved name, in any case", async () => {
    const db = new DatabaseSync(temp.files.database);
    for (const step of MIGRATIONS.slice(0, BEFORE)) step(db);
    db.exec(`PRAGMA user_version = ${BEFORE}`);
    db.exec("INSERT INTO boards (id, key) VALUES ('prj_a', 'ONE'), ('prj_b', 'TWO'), ('prj_c', 'SIX'), ('prj_d', 'TEN')");
    const item = db.prepare(
      "INSERT INTO items (board_id, number, title, status, project_name, created_at, updated_at) VALUES (?, 1, 'x', 'todo', ?, 't', 't')",
    );
    item.run("prj_a", "All");
    item.run("prj_b", "own");
    item.run("prj_c", "CURRENT");
    item.run("prj_d", "allotment");
    db.close();

    const names = (await temp.open().projects()).map((project) => project.name).sort();
    expect(names).toEqual(["All (ONE)", "CURRENT (SIX)", "allotment", "own (TWO)"]);
  });

  it("replaces a file left at the copy's name, such as a copy cut short, with a whole copy", async () => {
    writeOldDatabase(temp.files.database, BEFORE, "with items");
    mkdirSync(temp.files.backups, { recursive: true });
    const copyPath = join(temp.files.backups, `taskbook-schema-${BEFORE}.db`);
    writeFileSync(copyPath, "partial");
    await temp.open().projects();

    const copy = new DatabaseSync(copyPath, { readOnly: true });
    try {
      expect(schemaVersion(copy)).toBe(BEFORE);
      expect(copy.prepare("SELECT count(*) AS n FROM boards WHERE id = 'prj_a'").get()?.n).toBe(1);
    } finally {
      copy.close();
    }
    expect(readdirSync(temp.files.backups).filter((name) => name.startsWith("taskbook-schema-"))).toEqual([`taskbook-schema-${BEFORE}.db`]);
  });

  it("keeps a global board whose items are all deleted, since its counter shows it had some", async () => {
    const db = new DatabaseSync(temp.files.database);
    for (const step of MIGRATIONS.slice(0, BEFORE)) step(db);
    db.exec(`PRAGMA user_version = ${BEFORE}`);
    db.exec("INSERT INTO boards (id, key, next_task, next_note) VALUES ('global', 'T', 1, 3)");
    db.close();

    const projects = await temp.open().projects();
    expect(projects.map((project) => [project.name, project.key, project.nextNote, project.links])).toEqual([["Global", "T", 3, []]]);
  });

  it("makes no copy of a new database", async () => {
    await temp.open().projects();
    expect(readdirSync(temp.files.backups).filter((name) => name.startsWith("taskbook-schema-"))).toEqual([]);
  });

  it("keeps its copy through the daily rotation and makes no second one", async () => {
    writeOldDatabase(temp.files.database, BEFORE, "with items");
    const store = temp.open();
    await store.projects();
    for (let date = 1; date <= 9; date++) store.backup(new Date(2027, 0, date, 12));
    const kept = readdirSync(temp.files.backups);
    expect(kept).toContain(`taskbook-schema-${BEFORE}.db`);
    expect(kept.filter((name) => /^taskbook-\d{4}-/.test(name))).toHaveLength(7);

    store.close();
    await temp.open().projects();
    expect(readdirSync(temp.files.backups).filter((name) => name.startsWith("taskbook-schema-"))).toEqual([`taskbook-schema-${BEFORE}.db`]);
  });

  it("leaves a database untouched, apart from the copy, when it fails", async () => {
    writeOldDatabase(temp.files.database, BEFORE, "with items");
    // A draft that is no JSON stops the migration after it has renamed the boards.
    const db = temp.sqlite();
    db.exec("UPDATE drafts SET fields = 'not json' WHERE board_id = 'global'");
    const before = schemaOf(db);

    await expect(temp.open().projects()).rejects.toThrow(/JSON/);
    expect(schemaOf(db)).toEqual(before);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(BEFORE);
    expect(db.prepare("SELECT id FROM boards WHERE key = 'ALP'").get()?.id).toBe("prj_a");
  });
});

describe.each([1, 2, 3, 4, 5, 6, 7])("a database from schema version %i with held items", (version) => {
  /** Before version 5 a board's id is its Paseo project's; from version 7 sessions can have a grant row. */
  function writeHeld(): void {
    const db = new DatabaseSync(temp.files.database);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      for (const step of MIGRATIONS.slice(0, version)) step(db);
      db.exec(`PRAGMA user_version = ${version}`);
      const boards = version < 5 ? ["prj_a", "prj_b", "prj_c"] : ["tp_alp", "tp_bet", "tp_gam"];
      const keys = ["ALP", "BET", "GAM"];
      for (const [index, id] of boards.entries()) {
        if (version < 5) db.prepare("INSERT INTO boards (id, key, next_task) VALUES (?, ?, 3)").run(id, keys[index] ?? "");
        else db.prepare("INSERT INTO boards (id, name, key, next_task) VALUES (?, ?, ?, 3)").run(id, keys[index] ?? "", keys[index] ?? "");
      }
      const item = db.prepare(
        `INSERT INTO items (board_id, number, title, status, assignee_agent_id, released_from, created_at, updated_at, archived_at)
           VALUES (?, ?, 'x', ?, ?, ?, 't', 't', ?)`,
      );
      const [alp = "", bet = "", gam = ""] = boards;
      item.run(alp, 1, "todo", "s1", null, null);
      item.run(bet, 1, "done", "s1", null, "2026-01-01T00:00:00.000Z");
      item.run(gam, 1, "todo", null, "s2", null);
      item.run(gam, 2, "todo", "s2", null, null);
      item.run(bet, 2, "todo", "s3", null, null);
      item.run(alp, 2, "todo", null, "s4", null);
      if (version >= 7) {
        db.exec(`INSERT INTO session_grants (agent_id, granted, inherited_from, set_at)
                   VALUES ('s3', 1, NULL, 't'), ('s4', 0, NULL, 't')`);
      }
    } finally {
      db.close();
    }
  }

  it("keeps every held item reachable: each holder, and each session released from items, gets their projects as added", async () => {
    writeHeld();
    const store = temp.open();
    const id = Object.fromEntries((await store.projects()).map((project) => [project.key, project.id]));
    const access = async (agentId: string) => {
      const { set, access: current } = await store.access(agentId);
      return { set, access: current === "default" ? "default" : current.all ? "all" : [...current.added].sort() };
    };
    expect(await access("s1")).toEqual({ set: false, access: [id.ALP, id.BET].sort() });
    expect(await access("s2")).toEqual({ set: false, access: [id.GAM] });
    // A grant carries over: all stays all, without added projects; own only gains what it held.
    expect(await access("s3")).toEqual(version >= 7 ? { set: true, access: "all" } : { set: false, access: [id.BET] });
    expect(await access("s4")).toEqual({ set: version >= 7, access: [id.ALP] });
    if (version >= 7) {
      expect(temp.sqlite().prepare("SELECT count(*) AS n FROM session_added_projects WHERE agent_id = 's3'").get()?.n).toBe(0);
    }
    // Nothing is released by the upgrade.
    const holders = (await store.list()).map((item) => [item.key, item.assignee?.agentId ?? null, item.releasedFrom]);
    expect(holders.sort()).toEqual(
      [
        ["ALP-1", "s1", null],
        ["ALP-2", null, "s4"],
        ["BET-1", "s1", null],
        ["BET-2", "s3", null],
        ["GAM-1", null, "s2"],
        ["GAM-2", "s2", null],
      ].sort(),
    );
    // A successor that was not settled yet still inherits the predecessor's items and their projects.
    expect(await store.inheritAccess("s2", "n2")).toEqual({ all: false, added: [id.GAM] });
    expect(await store.inherit("s2", { agentId: "n2", title: null }, null)).toBe(2);
  });
});

describe("the migration to project default access (schema 9)", () => {
  it("converts v8 session_grants to 3-state mode and initializes boards with own-only default access", async () => {
    const db = new DatabaseSync(temp.files.database);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      for (const step of MIGRATIONS.slice(0, 8)) step(db);
      db.exec("PRAGMA user_version = 8");
      db.exec(`
        INSERT INTO boards (id, name, key) VALUES ('tp_alp', 'alpha', 'ALP'), ('tp_bet', 'beta', 'BET');
        INSERT INTO session_grants (agent_id, granted, inherited_from, set_at) VALUES
          ('s_all', 1, NULL, 't'),
          ('s_sel', 0, NULL, 't'),
          ('s_plain', 0, 's_old', 't');
        INSERT INTO session_added_projects (agent_id, board_id) VALUES
          ('s_sel', 'tp_bet'),
          ('s_legacy', 'tp_bet');
      `);
    } finally {
      db.close();
    }
    const store = temp.open();
    const projects = await store.projects();
    expect(projects.map((project) => [project.key, project.defaultAccess])).toEqual([
      ["ALP", { all: false, added: [] }],
      ["BET", { all: false, added: [] }],
    ]);
    expect(await store.access("s_all")).toEqual({ set: true, access: { all: true } });
    expect(await store.access("s_sel")).toEqual({ set: true, access: { all: false, added: ["tp_bet"] } });
    // Un-widened v8 grant rows become 'default' (preserving inherited_from) so they follow project defaults.
    expect(await store.access("s_plain")).toEqual({ set: true, access: "default" });
    expect(temp.sqlite().prepare("SELECT mode, inherited_from FROM session_grants WHERE agent_id = 's_plain'").get()).toEqual({
      mode: "default",
      inherited_from: "s_old",
    });
    // Legacy rows without a session_grants entry remain unsettled custom overrides.
    expect(await store.access("s_legacy")).toEqual({ set: false, access: { all: false, added: ["tp_bet"] } });
    // Snapshot omits 'default' sessions and includes overrides.
    expect((await store.snapshot()).sessionAccess).toEqual({
      s_all: { all: true },
      s_legacy: { all: false, added: ["tp_bet"] },
      s_sel: { all: false, added: ["tp_bet"] },
    });
  });
});
