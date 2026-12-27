import type { SubscriptionEvent } from "@getpaseo/plugin";
import type { PluginClientContext, PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { connected, currentBoard, startStore } from "../client/store.ts";
import { watchTasks } from "../shared/tasks.ts";

type Snapshot = SubscriptionEvent<typeof watchTasks>;

const snapshot = (title: string): Snapshot => ({
  tasks: [],
  projects: [],
  archivedEpics: [{ id: 1, key: "ALP-1", title }],
  archivedProjects: [],
  sessionAccess: {},
});

function watch(push: (event: Snapshot) => void, options: PluginSubscribeOptions) {
  let acknowledge!: () => void;
  let reject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, fail) => {
    acknowledge = resolve;
    reject = fail;
  });
  const release = vi.fn<() => void>();
  const handle = Object.assign(release, { ready, release: async () => release() }) satisfies PluginSubscriptionHandle;
  const close = (error?: Error) => options.onClosed?.(error ? { error } : {});
  return { handle, acknowledge, reject, close, push };
}

function start(firstSetup?: (attempt: ReturnType<typeof watch>) => void) {
  let current!: ReturnType<typeof watch>;
  const subscribe = vi.fn<PluginClientContext["subscribe"]>((contract, _input, onEvent, options = {}) => {
    current = watch((event) => onEvent(contract.event.parse(event)), options);
    if (subscribe.mock.calls.length === 1) firstSetup?.(current);
    return current.handle;
  });
  const client: Pick<PluginClientContext, "subscribe"> = { subscribe };
  const stop = startStore(client as PluginClientContext);
  onTestFinished(stop);
  return {
    client,
    subscribe,
    stop,
    get current() {
      return current;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps the last board on closure and resumes live updates only from the replacement watch", async () => {
  const store = start();
  const first = store.current;
  first.acknowledge();
  first.push(snapshot("before"));
  first.close(new Error("offline"));
  expect(currentBoard()).toEqual({ ...snapshot("before"), status: "error", error: "offline" });
  expect(first.handle).toHaveBeenCalledOnce();
  expect(connected()).toBe(store.client);

  vi.advanceTimersToNextTimer();
  expect(store.subscribe).toHaveBeenNthCalledWith(2, watchTasks, {}, expect.any(Function), expect.any(Object));
  store.current.acknowledge();
  await Promise.resolve();
  expect(currentBoard()).toEqual({ ...snapshot("before"), status: "error", error: "offline" });
  store.current.push(snapshot("recovered"));
  expect(currentBoard()).toEqual({ ...snapshot("recovered"), status: "ready", error: null });
  first.push(snapshot("late"));
  first.close();
  expect(currentBoard()).toEqual({ ...snapshot("recovered"), status: "ready", error: null });
  store.current.push(snapshot("updated"));
  expect(currentBoard()).toEqual({ ...snapshot("updated"), status: "ready", error: null });
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a rejected subscription once even when releasing it signals closure", async () => {
  const store = start();
  const first = store.current;
  first.handle.mockImplementation(() => first.close());
  first.reject(new Error("refused"));
  await Promise.resolve();
  expect(currentBoard()).toMatchObject({ status: "error", error: "refused" });
  expect(first.handle).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersToNextTimer();
  expect(store.subscribe).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("releases a watch closed during setup and ignores its later rejection", async () => {
  const store = start((attempt) => attempt.close());
  const first = store.current;
  expect(first.handle).toHaveBeenCalledOnce();
  expect(currentBoard()).toMatchObject({ status: "error", error: "The task board closed" });
  vi.advanceTimersToNextTimer();
  store.current.push(snapshot("new"));
  first.reject(new Error("late"));
  await Promise.resolve();
  expect(currentBoard()).toEqual({ ...snapshot("new"), status: "ready", error: null });
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off after a setup throw and repeated acknowledged closures until a snapshot arrives", async () => {
  const store = start(() => {
    throw new Error("unavailable");
  });
  expect(currentBoard()).toMatchObject({ status: "error", error: "unavailable" });
  function retryDelay() {
    expect(vi.getTimerCount()).toBe(1);
    const before = Date.now();
    vi.advanceTimersToNextTimer();
    return Date.now() - before;
  }
  const first = retryDelay();
  expect(first).toBeGreaterThan(0);
  const delays: number[] = [];
  for (let i = 0; i < 8; i++) {
    store.current.acknowledge();
    await Promise.resolve();
    expect(currentBoard().status).toBe("error");
    store.current.close();
    delays.push(retryDelay());
  }
  expect(delays[0]).toBe(2 * first);
  expect(delays[1]).toBe(4 * first);
  expect(delays).toEqual(delays.toSorted((a, b) => a - b));
  expect(delays.at(-1)).toBe(delays.at(-2));
  store.current.push(snapshot("back"));
  store.current.close();
  expect(retryDelay()).toBe(first);
});

it("cancels a pending retry on stop", () => {
  const store = start();
  store.current.close();
  expect(vi.getTimerCount()).toBe(1);
  store.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(store.current.handle).toHaveBeenCalledOnce();
  expect(currentBoard().status).toBe("loading");
  expect(connected).toThrow();
});

it("releases an active watch and ignores its callbacks after a new client starts", async () => {
  const old = start();
  old.stop();
  expect(old.current.handle).toHaveBeenCalledOnce();
  const replacement = start();
  replacement.current.push(snapshot("current"));
  old.current.push(snapshot("late"));
  old.current.close();
  old.current.reject(new Error("late"));
  await Promise.resolve();
  expect(connected()).toBe(replacement.client);
  expect(currentBoard()).toEqual({ ...snapshot("current"), status: "ready", error: null });
  expect(vi.getTimerCount()).toBe(0);
});
