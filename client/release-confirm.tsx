import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { DetachedTask, ReleasedItem, ReleasingChange } from "../shared/tasks";
import { doneText, releasedLine, untoldText } from "./access";
import { type ConfirmationSnapshot, type PendingRelease, ReleaseConfirmationController } from "./release-confirmation";
import { previewRelease } from "./store";
import { Button, type Theme } from "./ui";

/** What a change from the apps answers besides its result. */
interface Outcome {
  released: ReleasedItem[];
  untold: string[];
}

export interface ReleaseConfirmation {
  pending: PendingRelease | null;
  /** A preview or a change is running. */
  busy: boolean;
  /**
   * Asks the daemon what `change` would release; writes it with `commit` at once when it would
   * release nothing, else waits for `confirm`. A refusal or failure shows as a toast.
   */
  request(change: ReleasingChange, verb: string, commit: (detached: DetachedTask[]) => Promise<void>): Promise<void>;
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
 *
 * Pass `revision` for forms that stay editable while a preview or confirmation is open: changing
 * `revision` clears any pending confirmation and drops an in-flight preview so stale values cannot
 * be saved.
 */
export function useReleaseConfirmation(revision?: unknown): ReleaseConfirmation {
  const toast = useToast();
  const errorRef = useRef(toast.error);
  errorRef.current = toast.error;
  const [, setSnapshot] = useState<ConfirmationSnapshot>({ pending: null, busy: false });
  const [controller] = useState(
    () => new ReleaseConfirmationController(previewRelease, (msg) => errorRef.current(msg), setSnapshot, revision),
  );
  useEffect(() => controller.sync(revision), [controller, revision]);
  // A dismissed form must not commit when a pending preview comes back empty.
  useEffect(() => () => controller.cancel(), [controller]);
  const { pending, busy } = controller.snapshot(revision);
  return {
    pending,
    busy,
    request: (change, verb, commit) => {
      controller.sync(revision);
      return controller.request(change, verb, commit);
    },
    write: (commit) => controller.write(commit),
    confirm: () => controller.confirm(),
    cancel: () => controller.cancel(),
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
      {pending.detached.length > 0 ? (
        <Text style={muted}>These tasks will lose their epic and stay on their boards. Linking again won’t restore the relationships.</Text>
      ) : null}
      {pending.detached.map(({ key, epic }) => (
        <Text key={key} style={{ fontSize: 13, color: colors.foreground }}>
          {key} · remove from {epic}
        </Text>
      ))}
      {pending.released.length > 0 ? (
        <Text style={muted}>
          {pending.released.length === 1
            ? "This releases an item, which falls outside the access of the session that holds it:"
            : "This releases these items, which fall outside the access of the sessions that hold them:"}
        </Text>
      ) : null}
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
