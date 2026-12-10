import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DEFAULT_GLOBAL_KEY, GLOBAL_BOARD, assigneeSchema, boardIdOf, statusSchema, suggestKey } from "../shared/tasks.js";

/** A board in `tasks.json`: a key and one counter. Frozen here, apart from the live board shape. */
const boardSchema = z.object({
  key: z.string(),
  formerKeys: z.array(z.string()),
  next: z.number().int().positive(),
});
type LegacyBoards = Record<string, z.infer<typeof boardSchema>>;

/** A task in `tasks.json` version 2. Frozen here, apart from the live item shape; its tags are not imported. */
const taskSchema = z.object({
  id: z.number().int().positive(),
  key: z.string(),
  number: z.number().int().positive(),
  formerPlaces: z.array(z.object({ boardId: z.string(), number: z.number().int().positive() })),
  formerKeys: z.array(z.string()),
  title: z.string(),
  description: z.string(),
  status: statusSchema,
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  tags: z.array(z.string()),
  assignee: assigneeSchema.nullable(),
  releasedFrom: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type LegacyTask = z.infer<typeof taskSchema>;

/** `tasks.json` version 2: the plugin's store before SQLite. */
const fileSchema = z.object({
  version: z.literal(2),
  /** The next internal task id. */
  nextId: z.number().int().positive(),
  boards: z.record(z.string(), boardSchema),
  tasks: z.array(taskSchema),
});
export type LegacyFile = z.infer<typeof fileSchema>;

/** Version 1: one global counter shown as `#n`, no boards or assignees. */
const fileV1Schema = z.object({
  version: z.literal(1),
  nextId: z.number().int().positive(),
  tasks: z.array(
    z.object({
      id: z.number().int().positive(),
      title: z.string(),
      description: z.string(),
      status: statusSchema,
      projectId: z.string().nullable(),
      projectName: z.string().nullable(),
      tags: z.array(z.string()),
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
});

/** Every key in use or reserved, upper-case. */
function takenKeys(boards: LegacyBoards): Set<string> {
  return new Set(Object.values(boards).flatMap((board) => [board.key, ...board.formerKeys]));
}

/** Converts a version-1 file: each project gets a board, numbered in the order tasks were made. */
export function migrateV1(old: z.infer<typeof fileV1Schema>): LegacyFile {
  const boards: LegacyBoards = { [GLOBAL_BOARD]: { key: DEFAULT_GLOBAL_KEY, formerKeys: [], next: 1 } };
  const tasks: LegacyTask[] = [];
  for (const task of [...old.tasks].sort((a, b) => a.id - b.id)) {
    const boardId = boardIdOf(task.projectId);
    boards[boardId] ??= { key: suggestKey(task.projectName ?? "project", takenKeys(boards)), formerKeys: [], next: 1 };
    const board = boards[boardId];
    const number = board.next++;
    tasks.push({
      ...task,
      key: `${board.key}-${number}`,
      number,
      formerPlaces: [],
      formerKeys: [],
      assignee: null,
      releasedFrom: null,
    });
  }
  return { version: 2, nextId: old.nextId, boards, tasks };
}

/** Reads `tasks.json`, version 1 or 2. Throws when it does not parse; the file is left as it is. */
export function readLegacy(file: string): LegacyFile {
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    const v1 = fileV1Schema.safeParse(data);
    return v1.success ? migrateV1(v1.data) : fileSchema.parse(data);
  } catch (err) {
    throw new Error(`${file} is not a valid task file, so it was not imported; fix it or restore ${file}.bak (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Writes the file's boards and tasks into an empty database in one transaction: ids, keys, numbers,
 * former keys and places, assignees and timestamps as they were, and a `migrated` event per task.
 * Tags are left out, as the database has none since schema version 3. Keys are not stored; they
 * follow from each task's board and number.
 */
export function importLegacy(db: DatabaseSync, data: LegacyFile, at: string): void {
  const board = db.prepare("INSERT INTO boards (id, key, next_task) VALUES (?, ?, ?)");
  const formerKey = db.prepare("INSERT INTO board_former_keys (key, board_id, position) VALUES (?, ?, ?)");
  const item = db.prepare(
    `INSERT INTO items (id, board_id, number, title, description, status, project_name,
       assignee_agent_id, assignee_title, released_from, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const place = db.prepare("INSERT INTO item_former_places (item_id, position, board_id, number) VALUES (?, ?, ?, ?)");
  const event = db.prepare("INSERT INTO events (item_id, at, actor, type) VALUES (?, ?, 'system', 'migrated')");

  db.exec("BEGIN IMMEDIATE");
  try {
    const boards = { [GLOBAL_BOARD]: { key: DEFAULT_GLOBAL_KEY, formerKeys: [], next: 1 }, ...data.boards };
    for (const [id, { key, formerKeys, next }] of Object.entries(boards)) {
      board.run(id, key, next);
      formerKeys.forEach((former, position) => formerKey.run(former, id, position));
    }
    for (const task of [...data.tasks].sort((a, b) => a.id - b.id)) {
      item.run(
        task.id,
        boardIdOf(task.projectId),
        task.number,
        task.title,
        task.description,
        task.status,
        task.projectName,
        task.assignee?.agentId ?? null,
        task.assignee?.title ?? null,
        task.releasedFrom,
        task.createdAt,
        task.updatedAt,
      );
      task.formerPlaces.forEach((former, position) => place.run(task.id, position, former.boardId, former.number));
      event.run(task.id, at);
    }
    // Ids of deleted tasks stay unused, as `nextId` kept them.
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'items'").run();
    const maxId = Math.max(0, ...data.tasks.map((task) => task.id));
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('items', ?)").run(Math.max(data.nextId - 1, maxId));
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}
