import { describe, expect, it } from "vitest";
import type { Snapshot } from "../server/store.ts";
import { USER } from "../shared/tasks.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();

describe("a session's grant from /pboard", () => {
  it("is set and taken back per session, and unset for a session it was never set for", async () => {
    const store = temp.open();
    expect(await store.grant("a1")).toBeNull();
    await store.setGrant("a1", true);
    expect(await store.grant("a1")).toBe(true);
    expect(await store.grant("a2")).toBeNull();
    await store.setGrant("a1", false);
    expect(await store.grant("a1")).toBe(false);
    // Setting it again changes nothing and writes nothing.
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await store.setGrant("a1", false);
    expect(pushed).toEqual([]);
  });

  it("survives reopening the store", async () => {
    const first = temp.open();
    await first.setGrant("a1", true);
    await first.setGrant("a2", false);
    first.close();
    const second = temp.open();
    expect(await second.grant("a1")).toBe(true);
    expect(await second.grant("a2")).toBe(false);
    expect((await second.snapshot()).grantedSessions).toEqual(["a1"]);
  });

  it("is pushed to the apps with the board, for the sessions that have it", async () => {
    const store = temp.open();
    const pushed: Snapshot[] = [];
    store.onChange((snapshot) => pushed.push(snapshot));
    await store.setGrant("a2", true);
    await store.setGrant("a1", true);
    await store.setGrant("a2", false);
    expect(pushed.map((snapshot) => snapshot.grantedSessions)).toEqual([["a2"], ["a1", "a2"], ["a1"]]);
  });

  it("stays when the session is archived and when its project is", async () => {
    const { store, alpha } = await temp.board();
    await store.setGrant("a1", true);
    await store.release("a1");
    await store.archiveProject(alpha, USER);
    expect(await store.grant("a1")).toBe(true);
  });
});

describe("a handoff successor's grant", () => {
  it("is its predecessor's, also when the predecessor never had one", async () => {
    const store = temp.open();
    await store.setGrant("old", true);
    expect(await store.inheritGrant("old", "new")).toBe(true);
    expect(await store.grant("new")).toBe(true);
    expect(await store.inheritGrant("plain", "next")).toBe(false);
    expect(await store.grant("next")).toBe(false);
    // The predecessor keeps its own.
    expect(await store.grant("old")).toBe(true);
    expect(await store.grant("plain")).toBeNull();
  });

  it("is settled once: what the predecessor gets or loses later does not reach it, and its own setting stays", async () => {
    const store = temp.open();
    await store.inheritGrant("old", "new");
    await store.setGrant("old", true);
    expect(await store.inheritGrant("old", "new")).toBe(false);

    await store.setGrant("old2", true);
    await store.inheritGrant("old2", "new2");
    await store.setGrant("new2", false);
    expect(await store.inheritGrant("old2", "new2")).toBe(false);
    await store.setGrant("old2", false);
    await store.setGrant("new", true);
    expect(await store.inheritGrant("old", "new")).toBe(true);
  });

  it("records the session it came from, and none for one the user set", async () => {
    const store = temp.open();
    await store.setGrant("old", true);
    await store.inheritGrant("old", "new");
    const rows = temp.sqlite().prepare("SELECT agent_id, granted, inherited_from FROM session_grants ORDER BY agent_id").all();
    expect(rows).toEqual([
      { agent_id: "new", granted: 1, inherited_from: "old" },
      { agent_id: "old", granted: 1, inherited_from: null },
    ]);
    // The user's own setting replaces where it came from, also when it sets what the session inherited.
    await store.setGrant("new", true);
    expect(temp.sqlite().prepare("SELECT granted, inherited_from FROM session_grants WHERE agent_id = 'new'").get()).toEqual({
      granted: 1,
      inherited_from: null,
    });
  });
});
