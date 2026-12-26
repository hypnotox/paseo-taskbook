import { describe, expect, it } from "vitest";
import { type ConfirmationSnapshot, type PreviewResult, ReleaseConfirmationController } from "../client/release-confirmation.ts";
import { paseoProjectIdSchema, taskProjectIdSchema } from "../shared/projects.ts";
import type { ReleasedItem, ReleasingChange } from "../shared/tasks.ts";

const project = (id: string) => taskProjectIdSchema.parse(id);
const released: ReleasedItem[] = [{ key: "ALP-1", title: "item", assignee: { agentId: "a1", title: "session" } }];
const moveChange: ReleasingChange = { kind: "update", id: 1, patch: { projectId: project("tp_beta") } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ReleaseConfirmationController", () => {
  it("waits for confirmation for epic detachments alone and commits only the previewed links", async () => {
    const detached = [{ key: "PT-1", epic: "PP-1" }];
    const controller = new ReleaseConfirmationController(
      async () => ({ ok: true, released: [], detached }),
      () => {},
      () => {},
    );
    const confirmed: unknown[] = [];
    await controller.request(
      { kind: "unlink", id: project("pp"), paseoProjectId: paseoProjectIdSchema.parse("folder") },
      "unlink",
      async (links) => {
        confirmed.push(links);
      },
    );
    expect(confirmed).toEqual([]);
    expect(controller.snapshot().pending?.change).toMatchObject({ kind: "unlink", paseoProjectId: "folder" });
    expect(controller.snapshot().pending?.detached).toEqual(detached);
    controller.confirm();
    expect(confirmed).toEqual([detached]);
  });
  it("commits immediately when the preview releases nothing, and waits for confirm when it does", async () => {
    const errors: string[] = [];
    const snapshots: ConfirmationSnapshot[] = [];
    let previewAnswer: PreviewResult = { ok: true, released: [] };
    const controller = new ReleaseConfirmationController(
      async () => previewAnswer,
      (msg) => errors.push(msg),
      (snap) => snapshots.push(snap),
      "v1",
    );

    let commits = 0;
    await controller.request(moveChange, "move", async () => {
      commits += 1;
    });
    expect(commits).toBe(1);
    expect(controller.snapshot("v1")).toEqual({ pending: null, busy: false });

    previewAnswer = { ok: true, released };
    await controller.request(moveChange, "move", async () => {
      commits += 1;
    });
    expect(commits).toBe(1);
    expect(controller.snapshot("v1").pending?.verb).toBe("move");
    expect(controller.snapshot("v1").pending?.released).toEqual(released);

    controller.confirm();
    await Promise.resolve();
    expect(commits).toBe(2);
    expect(controller.snapshot("v1")).toEqual({ pending: null, busy: false });
    expect(errors).toEqual([]);
  });

  it("invalidates a pending confirmation when the form revision changes so stale edits are never saved", async () => {
    const controller = new ReleaseConfirmationController(
      async () => ({ ok: true, released }),
      () => {},
      () => {},
      "before-edit",
    );

    const saved: string[] = [];
    await controller.request(moveChange, "move", async () => {
      saved.push("old-title");
    });
    expect(controller.snapshot("before-edit").pending).not.toBeNull();

    // Even before sync runs, a newer revision hides the stale pending confirmation.
    expect(controller.snapshot("after-edit").pending).toBeNull();

    controller.sync("after-edit");
    expect(controller.snapshot("after-edit").pending).toBeNull();
    controller.confirm();
    await Promise.resolve();
    expect(saved).toEqual([]);
  });

  it("drops an in-flight preview when the form revision changes before the preview settles", async () => {
    const first = deferred<PreviewResult>();
    const second = deferred<PreviewResult>();
    const previews = [first.promise, second.promise];
    const errors: string[] = [];
    const controller = new ReleaseConfirmationController(
      () => {
        const next = previews.shift();
        if (!next) throw new Error("unexpected preview");
        return next;
      },
      (msg) => errors.push(msg),
      () => {},
      "v1",
    );

    const saved: string[] = [];
    const pendingFirst = controller.request(moveChange, "move", async () => {
      saved.push("v1");
    });
    expect(controller.snapshot("v1").busy).toBe(true);

    // User edits the form while the first preview is still in flight.
    controller.sync("v2");
    expect(controller.snapshot("v2")).toEqual({ pending: null, busy: false });

    // User saves the new edits before the first preview even settles.
    const pendingSecond = controller.request(moveChange, "move", async () => {
      saved.push("v2");
    });
    expect(controller.snapshot("v2").busy).toBe(true);

    // First preview settles (even with zero releases, or an error) — must not commit v1 or clear v2's busy state.
    first.resolve({ ok: true, released: [] });
    await pendingFirst;
    expect(saved).toEqual([]);
    expect(controller.snapshot("v2").busy).toBe(true);

    // Second preview settles and commits v2.
    second.resolve({ ok: true, released: [] });
    await pendingSecond;
    expect(saved).toEqual(["v2"]);
    expect(controller.snapshot("v2")).toEqual({ pending: null, busy: false });
    expect(errors).toEqual([]);
  });

  it("reports preview refusals and commit errors and keeps busy accurate", async () => {
    const errors: string[] = [];
    let answer: PreviewResult = { ok: false, message: "refused" };
    const controller = new ReleaseConfirmationController(
      async () => answer,
      (msg) => errors.push(msg),
      () => {},
    );

    await controller.request(moveChange, "move", async () => {});
    expect(errors).toEqual(["refused"]);
    expect(controller.snapshot().busy).toBe(false);

    answer = { ok: true, released: [] };
    await controller.request(moveChange, "move", async () => {
      throw new Error("save boom");
    });
    expect(errors).toEqual(["refused", "save boom"]);
    expect(controller.snapshot().busy).toBe(false);
  });

  it("cancels both a pending confirmation and an in-flight preview", async () => {
    const inFlight = deferred<PreviewResult>();
    const controller = new ReleaseConfirmationController(
      () => inFlight.promise,
      () => {},
      () => {},
    );
    let commits = 0;
    const pending = controller.request(moveChange, "move", async () => {
      commits += 1;
    });
    expect(controller.snapshot().busy).toBe(true);
    controller.cancel();
    expect(controller.snapshot()).toEqual({ pending: null, busy: false });
    inFlight.resolve({ ok: true, released: [] });
    await pending;
    expect(commits).toBe(0);
    expect(controller.snapshot()).toEqual({ pending: null, busy: false });
  });
});
