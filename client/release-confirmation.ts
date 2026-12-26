import { errorMessage } from "paseo-plugin-core";
import type { DetachedTask, ReleasedItem, ReleasingChange } from "../shared/tasks";

/** A change waiting for the user to confirm the items it would release. */
export interface PendingRelease {
  change: ReleasingChange;
  detached: DetachedTask[];
  released: ReleasedItem[];
  /** What the change does, as in "Really unlink?". */
  verb: string;
  commit(): Promise<void>;
}

/** What the preview RPC answers. */
export type PreviewResult = { ok: true; released: ReleasedItem[]; detached?: DetachedTask[] | undefined } | { ok: false; message: string };

export interface ConfirmationSnapshot {
  pending: PendingRelease | null;
  /** A preview or a change is running. */
  busy: boolean;
}

/**
 * State machine for confirming a change that can release items for lost access: previews first,
 * commits at once when nothing would be released, and otherwise waits for `confirm`.
 *
 * Callers with editable form state pass a `revision` value to `sync`; any change to `revision`
 * invalidates a pending confirmation and drops an in-flight preview so stale form values are never
 * saved.
 */
export class ReleaseConfirmationController {
  private readonly preview: (change: ReleasingChange) => Promise<PreviewResult>;
  private readonly onError: (message: string) => void;
  private readonly onChange: (snapshot: ConfirmationSnapshot) => void;
  private revision: unknown;
  private generation = 0;
  private activeRun = 0;
  private previewRun: number | null = null;
  private pending: PendingRelease | null = null;
  private pendingRevision: unknown = undefined;
  private busy = false;

  constructor(
    preview: (change: ReleasingChange) => Promise<PreviewResult>,
    onError: (message: string) => void,
    onChange: (snapshot: ConfirmationSnapshot) => void,
    initialRevision: unknown = undefined,
  ) {
    this.preview = preview;
    this.onError = onError;
    this.onChange = onChange;
    this.revision = initialRevision;
  }

  /** Current view for `revision`; hides a stale confirmation or preview immediately once `revision` differs. */
  snapshot(revision: unknown = this.revision): ConfirmationSnapshot {
    const stalePreview = !Object.is(revision, this.revision) && this.previewRun !== null && this.previewRun === this.activeRun;
    return {
      pending: Object.is(revision, this.pendingRevision) ? this.pending : null,
      busy: stalePreview ? false : this.busy,
    };
  }

  /** Invalidates any pending confirmation or in-flight preview when the form's state changes. */
  sync(revision: unknown): void {
    if (Object.is(revision, this.revision)) return;
    this.revision = revision;
    this.cancel();
  }

  async request(change: ReleasingChange, verb: string, commit: (detached: DetachedTask[]) => Promise<void>): Promise<void> {
    const gen = ++this.generation;
    const runId = ++this.activeRun;
    const revision = this.revision;
    this.previewRun = runId;
    this.pending = null;
    this.busy = true;
    this.emit();
    let preview: PreviewResult;
    try {
      preview = await this.preview(change);
    } catch (err) {
      if (this.generation === gen) this.onError(errorMessage(err));
      this.finishPreview(runId);
      return;
    }
    if (this.generation !== gen) {
      this.finishPreview(runId);
      return;
    }
    if (!preview.ok) {
      this.onError(preview.message);
      this.finishPreview(runId);
      return;
    }
    this.previewRun = null;
    const detached = preview.detached ?? [];
    if (preview.released.length > 0 || detached.length > 0) {
      this.pending = { change, released: preview.released, detached, verb, commit: () => commit(detached) };
      this.pendingRevision = revision;
      if (this.activeRun === runId) this.busy = false;
      this.emit();
      return;
    }
    await this.runCommit(runId, () => commit(detached));
  }

  async write(commit: () => Promise<void>): Promise<void> {
    this.generation += 1;
    const runId = ++this.activeRun;
    this.previewRun = null;
    this.pending = null;
    this.busy = true;
    this.emit();
    await this.runCommit(runId, commit);
  }

  confirm(): void {
    if (!this.pending || this.busy || !Object.is(this.revision, this.pendingRevision)) return;
    const { commit } = this.pending;
    this.generation += 1;
    const runId = ++this.activeRun;
    this.previewRun = null;
    this.pending = null;
    this.busy = true;
    this.emit();
    void this.runCommit(runId, commit);
  }

  cancel(): void {
    this.generation += 1;
    let changed = false;
    if (this.pending !== null) {
      this.pending = null;
      changed = true;
    }
    if (this.previewRun !== null && this.previewRun === this.activeRun) {
      this.previewRun = null;
      this.busy = false;
      changed = true;
    }
    if (changed) this.emit();
  }

  private finishPreview(runId: number): void {
    if (this.previewRun === runId) this.previewRun = null;
    if (this.activeRun === runId && this.busy) {
      this.busy = false;
      this.emit();
    }
  }

  private async runCommit(runId: number, commit: () => Promise<void>): Promise<void> {
    try {
      await commit();
    } catch (err) {
      this.onError(errorMessage(err));
    } finally {
      if (this.activeRun === runId) {
        this.busy = false;
        this.emit();
      }
    }
  }

  private emit(): void {
    this.onChange({ pending: this.pending, busy: this.busy });
  }
}
