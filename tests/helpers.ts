import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach } from "vitest";
import { taskTools } from "../server/agent-tools.ts";
import { type HolderPlaces, type StoreFiles, TaskStore } from "../server/store.ts";
import { type Project, paseoProjectIdSchema, type TaskProjectId } from "../shared/projects.ts";
import { type Actor, type NewProject, USER } from "../shared/tasks.ts";

/** The Paseo projects the tests' stand-in for Paseo lists, by id; each is rooted at `/work/<name>`. */
const PASEO_PROJECTS: Readonly<Record<string, string>> = { prj_a: "alpha", prj_b: "beta", prj_c: "gamma" };

/** A Paseo project's id as the plugin types it. */
export const paseoId = (id: string) => paseoProjectIdSchema.parse(id);

/**
 * A store with the projects most tests work in: `alpha` (key `ALP`), `beta` (`BET`) and `gamma`
 * (`GAM`), each linked to the stand-in's Paseo project of the same name, and `inbox` (key `T`)
 * without a link.
 */
interface Board {
  store: TaskStore;
  alpha: TaskProjectId;
  beta: TaskProjectId;
  gamma: TaskProjectId;
  inbox: TaskProjectId;
}

/** Creates the projects of `Board` in the store. */
async function seedProjects(store: TaskStore): Promise<Omit<Board, "store">> {
  const linked = async (name: string, paseoProjectId: string) => {
    const { id } = await createFor(store, { name, paseoProjectId: paseoId(paseoProjectId) });
    return id;
  };
  return {
    alpha: await linked("alpha", "prj_a"),
    beta: await linked("beta", "prj_b"),
    gamma: await linked("gamma", "prj_c"),
    inbox: (await store.createProject({ name: "inbox", key: "T" })).id,
  };
}

/**
 * Links a folder as the apps do, releasing what falls outside the holders' access. `places` are the
 * holders' places, which a store whose sessions hold items needs; without holders it needs none.
 */
export async function link(
  store: TaskStore,
  id: TaskProjectId,
  paseoProjectId: string,
  places: HolderPlaces = new Map(),
): Promise<Project> {
  return (await store.linkProjectReleasing(id, paseoId(paseoProjectId), { places, actor: USER })).result;
}

/** Creates a project for a folder as the apps do; see `link`. */
export async function createFor(store: TaskStore, input: NewProject, places: HolderPlaces = new Map()): Promise<Project> {
  return (await store.createProjectReleasing(input, { places, actor: USER })).result;
}

/** Unlinks a folder as the apps do; see `link`. */
export async function unlink(
  store: TaskStore,
  id: TaskProjectId,
  paseoProjectId: string,
  places: HolderPlaces = new Map(),
): Promise<Project> {
  return (await store.unlinkProjectReleasing(id, paseoId(paseoProjectId), { places, actor: USER })).result;
}

export const session = (agentId: string) => ({ agentId, title: `session ${agentId}` });

export const agent = (agentId: string, title: string | null = agentId): Actor => ({ kind: "agent", agentId, title });

export interface TempStores {
  /** The temporary directory of the current test. */
  readonly dir: string;
  readonly files: StoreFiles;
  /** A store on the current test's files, closed after the test. A new database has no projects. */
  open(): TaskStore;
  /** A store on the current test's files with the projects of `Board`, closed after the test. */
  board(): Promise<Board>;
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

  const open = () => {
    const store = new TaskStore(files(), (err) => {
      throw err;
    });
    closers.push(() => store.close());
    return store;
  };

  return {
    get dir() {
      return dir;
    },
    get files() {
      return files();
    },
    open,
    async board() {
      const store = open();
      return { store, ...(await seedProjects(store)) };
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

/** A session the stand-in for Paseo knows: its title, or its title with its folder and metadata. */
export type FakeSession = string | { title: string; cwd: string; workspaceId?: string; metadata?: Record<string, string> };

/** What the stand-in for Paseo was asked to send to agents, and the agents it fails to reach. */
export interface Inbox {
  /** Each message as agent id, text and options. */
  sent: [string, string, unknown][];
  /** Agent ids whose messages fail to send. */
  unreachable: string[];
}

export const inbox = (unreachable: string[] = []): Inbox => ({ sent: [], unreachable });

/**
 * A stand-in for the part of Paseo's API the plugin uses: the projects in `PASEO_PROJECTS`, the
 * workspaces in `workspaces` (id to Paseo project id), and the sessions in `sessions` by id. A
 * session given by its title alone works in `/work/alpha`. A workspace in `failing` throws when it
 * is looked up. Messages to agents go to `messages`.
 */
export function fakePaseo(
  sessions: Record<string, FakeSession> = {},
  workspaces: Record<string, string> = {},
  failing: readonly string[] = [],
  messages: Inbox = inbox(),
): AgentToolContext["paseo"] {
  const agentOf = (id: string, known: FakeSession) => {
    const { title, cwd, workspaceId = null, metadata = {} } = typeof known === "string" ? { title: known, cwd: "/work/alpha" } : known;
    return { id, title, cwd, workspaceId, metadata };
  };
  const paseo = {
    projects: { list: async () => ({ projects: Object.entries(PASEO_PROJECTS).map(paseoProject) }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          if (failing.includes(id)) throw new Error(`workspace ${id} lookup failed`);
          return id in workspaces ? { projectId: workspaces[id] } : null;
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const known = sessions[id];
          return known === undefined ? null : { agent: agentOf(id, known), project: null };
        },
        send: async (text: string, options: unknown) => {
          if (messages.unreachable.includes(id)) throw new Error(`${id} is offline`);
          messages.sent.push([id, text, options]);
        },
      }),
    },
  };
  return paseo as unknown as AgentToolContext["paseo"];
}

/** A tool call's context: a session with this id, working in `cwd`, in the workspace `workspaceId` if any, with this metadata. */
export function toolContext(
  agentId: string,
  cwd: string,
  paseo = fakePaseo(),
  workspaceId: string | null = null,
  metadata: Record<string, string> = {},
): AgentToolContext {
  const hookAgent = { id: agentId, title: `session ${agentId}`, cwd, workspaceId, metadata };
  return { agent: hookAgent as unknown as AgentToolContext["agent"], paseo, signal: new AbortController().signal };
}

/** The session whose tools `sessionTools` calls: `a1` in `/work/alpha`, the folder linked to project alpha, unless told otherwise. */
export interface ToolSession {
  agentId?: string;
  cwd?: string;
  /** The session's workspace, which `paseo` must know or fail on. */
  workspaceId?: string | null;
  /** What plugins stored on the session, such as paseo-continuity's predecessor. */
  metadata?: Record<string, string>;
  /** The stand-in for Paseo; by default one that knows the session `a2`, titled "other session", in `/work/alpha`. */
  paseo?: AgentToolContext["paseo"];
}

/**
 * Calls the store's tools as one session, parsing each input with the tool's own schema as Paseo
 * does. The session has its own project only unless the test sets its access with `store.setAccess`.
 */
export function sessionTools(
  store: TaskStore,
  { agentId = "a1", cwd = "/work/alpha", workspaceId = null, metadata = {}, paseo = fakePaseo({ a2: "other session" }) }: ToolSession = {},
) {
  const byName = new Map(taskTools(store).map((tool) => [tool.name, tool]));
  const context = toolContext(agentId, cwd, paseo, workspaceId, metadata);
  return async (name: string, input: Record<string, unknown> = {}) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const result = await tool.execute(tool.input.parse(input), context);
    return { text: result.text ?? "", isError: result.isError === true };
  };
}
