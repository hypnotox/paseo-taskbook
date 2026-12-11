import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const BACKUP_NAME = /^taskbook-\d{4}-\d{2}-\d{2}\.db$/;

/** The local calendar day, `2026-12-09`. */
function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Copies the database to `<dir>/taskbook-<day>.db` with `VACUUM INTO`, unless that day's copy
 * exists, then deletes all but the newest `keep` copies. Returns the new copy's path, or null when
 * the day already had one.
 */
export function backupDaily(db: DatabaseSync, dir: string, now: Date, keep: number): string | null {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `taskbook-${localDay(now)}.db`);
  const made = !existsSync(target);
  if (made) db.prepare("VACUUM INTO ?").run(target);
  const copies = readdirSync(dir)
    .filter((name) => BACKUP_NAME.test(name))
    .sort()
    .reverse();
  for (const old of copies.slice(keep)) rmSync(join(dir, old));
  return made ? target : null;
}

/**
 * Copies the database as it is before a schema upgrade to `<dir>/taskbook-schema-<version>.db`,
 * where `version` is the schema the copy holds. The daily rotation neither counts nor deletes a
 * file of that name, so the copy stays until the user removes it. Returns its path, or null when
 * an earlier attempt at the same upgrade already made it.
 */
export function backupBeforeUpgrade(db: DatabaseSync, dir: string, version: number): string | null {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `taskbook-schema-${version}.db`);
  if (existsSync(target)) return null;
  db.prepare("VACUUM INTO ?").run(target);
  return target;
}
