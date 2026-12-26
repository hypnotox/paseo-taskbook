import { useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useState } from "react";
import { Text, View } from "react-native";
import { type BulkAction, STATUS_LABEL, type Task } from "../shared/tasks";
import { StatusDropdown } from "./status-dropdown";
import { bulkTasks } from "./store";
import { Button, type Theme } from "./ui";

interface Selection {
  ids: ReadonlySet<number>;
  phase: "select" | "confirm" | "saving";
}

const selecting = (items: readonly Task[]): Selection => ({ ids: new Set(items.map((item) => item.id)), phase: "select" });

/** Selection is local to this list. Collapsing a section or losing a match also cancels its confirmation. */
export function useBulkSelection(eligible: readonly Task[]) {
  const toast = useToast();
  const [selection, setSelection] = useState<Selection | null>(null);
  const close = () => setSelection(null);
  const start = () => setSelection(selecting([]));
  if (!selection) return { start, close, active: null };

  const { ids, phase } = selection;
  const items = eligible.filter((item) => ids.has(item.id));
  if (phase !== "saving" && items.length !== ids.size) setSelection(selecting(items));

  const toggle = (id: number) => {
    const next = new Set(ids);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection({ ids: next, phase: "select" });
  };
  const selectable = new Set(eligible.map((item) => item.id));
  const row = (task: Task) => ({
    checked: ids.has(task.id),
    onToggle: selectable.has(task.id) && phase !== "saving" ? () => toggle(task.id) : undefined,
  });
  const apply = async (action: BulkAction) => {
    const pending: Selection = { ids, phase: "saving" };
    setSelection(pending);
    try {
      const { changed } = await bulkTasks(
        items.map((item) => item.id),
        action,
      );
      const count = `${changed} item${changed === 1 ? "" : "s"}`;
      toast.show(action.type === "archive" ? `Archived ${count}` : `Moved ${count} to ${STATUS_LABEL[action.status]}`, {
        variant: "success",
      });
      setSelection((current) => (current === pending ? null : current));
    } catch (error) {
      toast.error(`Bulk change failed: ${errorMessage(error)}`);
      setSelection((current) => (current === pending ? selecting(items) : current));
    }
  };

  const all = items.length === eligible.length && items.length > 0;
  return {
    start,
    close,
    active: {
      row,
      items,
      phase,
      all,
      empty: !eligible.length,
      apply,
      close,
      toggleAll: () => setSelection(selecting(all ? [] : eligible)),
      confirm: () => setSelection({ ids, phase: "confirm" }),
      cancel: () => setSelection({ ids, phase: "select" }),
    },
  };
}

export function BulkToolbar({ theme, selection }: { theme: Theme; selection: NonNullable<ReturnType<typeof useBulkSelection>["active"]> }) {
  const { colors } = theme;
  const { items, phase, apply, all } = selection;
  return (
    <View style={{ paddingVertical: 8, gap: 8, borderBottomWidth: 1, borderColor: colors.border }}>
      {phase === "saving" ? (
        <Text style={{ color: colors.foreground }}>Saving changes…</Text>
      ) : phase === "confirm" ? (
        <>
          <Text style={{ color: colors.foreground, fontSize: 14 }}>
            {`Archive ${items.length} item${items.length === 1 ? "" : "s"}? Restoring them won’t restore session assignments.`}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button theme={theme} label="Cancel" onPress={selection.cancel} />
            <Button theme={theme} label="Archive" kind="danger" onPress={() => apply({ type: "archive" })} />
          </View>
        </>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginRight: "auto" }}>
            <Button theme={theme} label={all ? "Clear all" : "Select all"} disabled={selection.empty} onPress={selection.toggleAll} />
            <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{items.length} selected</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <StatusDropdown
              key={items.map((item) => item.id).join(",")}
              theme={theme}
              items={items}
              onMove={(status) => apply({ type: "status", status })}
            />
            <Button theme={theme} label="Archive" icon="Archive" disabled={!items.length} onPress={selection.confirm} />
            <Button theme={theme} label="Cancel" onPress={selection.close} />
          </View>
        </View>
      )}
    </View>
  );
}
