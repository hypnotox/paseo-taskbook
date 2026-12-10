import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach } from "vitest";
import { type StoreFiles, TaskStore } from "../server/store.ts";
import type { Actor } from "../shared/tasks.ts";

/** Project names the tests' stand-in for Paseo knows; boards get keys from them (`alpha` → `ALP`). */
const PROJECTS: Readonly<Record<string, string>> = { prj_a: "alpha", prj_b: "beta", prj_c: "gamma" };

export const nameOf = async (projectId: string) => PROJECTS[projectId] ?? null;

export const session = (agentId: string) => ({ agentId, title: `session ${agentId}` });

export const agent = (agentId: string, title: string | null = agentId): Actor => ({ kind: "agent", agentId, title });

export interface TempStores {
  /** The temporary directory of the current test. */
  readonly dir: string;
  readonly files: StoreFiles;
  /** A store on the current test's files, closed after the test. */
  open(): TaskStore;
  /** A plain connection to the database, closed after the test, for hand edits and checks. */
  sqlite(): DatabaseSync;
}

/**
 * Gives each test of the calling file its own temporary directory with the store's files, and
 * removes it afterwards. Never points at the live data directory.
 */
export function tempStores(): TempStores {
  let dir = "";
  let closers: (() => void)[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "taskbook-test-"));
    closers = [];
  });

  afterEach(() => {
    for (const close of closers.reverse()) close();
    rmSync(dir, { recursive: true, force: true });
  });

  const files = (): StoreFiles => ({
    database: join(dir, "taskbook.db"),
    backups: join(dir, "backups"),
    attachments: join(dir, "attachments"),
  });

  return {
    get dir() {
      return dir;
    },
    get files() {
      return files();
    },
    open() {
      const store = new TaskStore(files(), (err) => {
        throw err;
      });
      closers.push(() => store.close());
      return store;
    },
    sqlite() {
      const db = new DatabaseSync(files().database);
      closers.push(() => db.close());
      return db;
    },
  };
}

/** A project as Paseo's `projects.list` reports it, rooted at `/work/<name>`. */
const paseoProject = ([projectId, name]: [string, string]) => ({
  projectId,
  projectCustomName: null,
  projectDisplayName: name,
  projectRootPath: `/work/${name}`,
});

/**
 * A stand-in for the part of Paseo's API the plugin uses: the projects in `PROJECTS`, no
 * workspaces, and the sessions in `sessions` by id.
 */
export function fakePaseo(sessions: Record<string, string> = {}): AgentToolContext["paseo"] {
  const paseo = {
    projects: { list: async () => ({ projects: Object.entries(PROJECTS).map(paseoProject) }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
    agents: {
      ref: (id: string) => ({
        refresh: async () => (id in sessions ? { agent: { id, title: sessions[id] } } : null),
      }),
    },
  };
  return paseo as unknown as AgentToolContext["paseo"];
}

/** A tool call's context: a session with this id, working in `cwd`. */
export function toolContext(agentId: string, cwd: string, paseo = fakePaseo()): AgentToolContext {
  const hookAgent = { id: agentId, title: `session ${agentId}`, cwd, workspaceId: null, metadata: {} };
  return { agent: hookAgent as unknown as AgentToolContext["agent"], paseo, signal: new AbortController().signal };
}
