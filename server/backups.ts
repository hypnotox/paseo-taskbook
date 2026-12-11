import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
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
 * where `version` is the schema the copy holds, and returns that path. The daily rotation neither
 * counts nor deletes a file of that name, so the copy stays until the user removes it.
 *
 * The copy is written under another name and renamed when complete, so a process killed halfway
 * leaves no file that passes for the copy. A copy from an earlier attempt at the same upgrade is
 * replaced: the database may have changed since.
 */
export function backupBeforeUpgrade(db: DatabaseSync, dir: string, version: number): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `taskbook-schema-${version}.db`);
  const partial = `${target}.partial`;
  // `VACUUM INTO` refuses a file that exists.
  rmSync(partial, { force: true });
  db.prepare("VACUUM INTO ?").run(partial);
  renameSync(partial, target);
  return target;
}
