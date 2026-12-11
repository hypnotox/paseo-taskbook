import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { type Draft, type DraftScope, type FormFields, formFieldsSchema } from "../shared/tasks.js";

/**
 * The `drafts` row a scope names: by item, or by project (`board_id`) and series for a project's
 * new item. The column names are fixed here, never input.
 */
function keyOf(scope: DraftScope): { columns: readonly string[]; values: SQLInputValue[] } {
  return "taskId" in scope
    ? { columns: ["item_id"], values: [scope.taskId] }
    : { columns: ["board_id", "series"], values: [scope.projectId, scope.series] };
}

const matching = (columns: readonly string[]) => columns.map((column) => `${column} = ?`).join(" AND ");

const draftRow = z.object({ fields: z.string(), base_updated_at: z.string().nullable(), saved_at: z.string() });

export function readDraft(db: DatabaseSync, scope: DraftScope): Draft | null {
  const { columns, values } = keyOf(scope);
  const found = db.prepare(`SELECT fields, base_updated_at, saved_at FROM drafts WHERE ${matching(columns)}`).get(...values);
  if (!found) return null;
  const row = draftRow.parse(found);
  return {
    fields: formFieldsSchema.parse(JSON.parse(row.fields)),
    baseUpdatedAt: row.base_updated_at,
    savedAt: row.saved_at,
  };
}

/** Replaces the scope's draft. An item scope must name an existing item; that a project scope names a project is the caller's check. */
export function writeDraft(db: DatabaseSync, scope: DraftScope, fields: FormFields, baseUpdatedAt: string | null, at: string): void {
  const { columns, values } = keyOf(scope);
  db.prepare(
    `INSERT INTO drafts (${columns.join(", ")}, fields, base_updated_at, saved_at) VALUES (${values.map(() => "?").join(", ")}, ?, ?, ?)
     ON CONFLICT (${columns.join(", ")}) DO UPDATE SET
       fields = excluded.fields, base_updated_at = excluded.base_updated_at, saved_at = excluded.saved_at`,
  ).run(...values, JSON.stringify(fields), baseUpdatedAt, at);
}

export function deleteDraft(db: DatabaseSync, scope: DraftScope): void {
  const { columns, values } = keyOf(scope);
  db.prepare(`DELETE FROM drafts WHERE ${matching(columns)}`).run(...values);
}
