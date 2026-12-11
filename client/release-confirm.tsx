import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { ReleasedItem, ReleasingChange } from "../shared/tasks";
import { doneText, releasedLine, untoldText } from "./access";
import { previewRelease } from "./store";
import { Button, type Theme } from "./ui";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A change waiting for the user to confirm the items it would release. */
interface Pending {
  released: ReleasedItem[];
  /** What the change does, as in "Really unlink?". */
  verb: string;
  commit(): Promise<void>;
}

/** What a change from the apps answers besides its result. */
interface Outcome {
  released: ReleasedItem[];
  untold: string[];
}

export interface ReleaseConfirmation {
  pending: Pending | null;
  /** A preview or a change is running. */
  busy: boolean;
  /**
   * Asks the daemon what `change` would release; writes it with `commit` at once when it would
   * release nothing, else waits for `confirm`. A refusal or failure shows as a toast.
   */
  request(change: ReleasingChange, verb: string, commit: () => Promise<void>): Promise<void>;
  /** Writes a change that cannot release anything, with the same busy state and failure toast. */
  write(commit: () => Promise<void>): Promise<void>;
  confirm(): void;
  cancel(): void;
  /** Shows a written change's success line with what it released, and the sessions that were not told. */
  report(done: string, outcome: Outcome): void;
}

/**
 * The confirmation of a change that releases items for lost access: a preview first, and only when
 * it would release items a second step that lists them, as Archive asks once more. The daemon
 * resolves again when the change is written, so it can release other items than listed.
 */
export function useReleaseConfirmation(): ReleaseConfirmation {
  const toast = useToast();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return {
    pending,
    busy,
    request: (change, verb, commit) =>
      run(async () => {
        setPending(null);
        const preview = await previewRelease(change);
        if (!preview.ok) throw new Error(preview.message);
        if (preview.released.length === 0) await commit();
        else setPending({ released: preview.released, verb, commit });
      }),
    write: (commit) => {
      setPending(null);
      return run(commit);
    },
    confirm: () => {
      if (!pending) return;
      setPending(null);
      void run(pending.commit);
    },
    cancel: () => setPending(null),
    report: (done, { released, untold }) => {
      toast.show(doneText(done, released), { variant: "success" });
      const warning = untoldText(untold);
      if (warning) toast.error(warning);
    },
  };
}

/** The second step of a confirmation: the items the change would release, with "Really …?" and Cancel. */
export function ReleaseConfirm({ theme, confirmation }: { theme: Theme; confirmation: ReleaseConfirmation }) {
  const { pending, busy } = confirmation;
  if (!pending) return null;
  const { colors } = theme;
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  return (
    <View style={{ gap: 6, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.statusWarning }}>
      <Text style={muted}>
        {pending.released.length === 1
          ? "This releases an item, which falls outside the access of the session that holds it:"
          : "This releases these items, which fall outside the access of the sessions that hold them:"}
      </Text>
      {pending.released.map((item) => (
        <Text key={item.key} style={{ fontSize: 13, color: colors.foreground }}>
          {releasedLine(item)}
        </Text>
      ))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button theme={theme} kind="danger" label={`Really ${pending.verb}?`} disabled={busy} onPress={confirmation.confirm} />
        <Button theme={theme} label="Cancel" onPress={confirmation.cancel} />
      </View>
    </View>
  );
}
