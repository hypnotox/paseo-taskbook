import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { type Assignee, epicOf, type ItemRef, type Task } from "../shared/tasks";
import { StatusBadge } from "./status-dropdown";
import { useBoard } from "./store";
import { type Theme, tint } from "./ui";

interface RowProps {
  theme: Theme;
  task: Task;
  /** The project's name, shown in the meta line; null to leave it out. */
  project: string | null;
  active?: boolean;
  selection?: { checked: boolean; onToggle: (() => void) | undefined } | undefined;
  onOpen(): void;
}

/** The session's current title when this client knows it, else the one saved with the task. */
export function useAssigneeTitle(assignee: Assignee | null): string | null {
  const live = useAgent(assignee?.agentId ?? "", (agent) => agent.title);
  if (!assignee) return null;
  return live || assignee.title || "untitled session";
}

/** What the meta line says about the item's kind: an epic's progress, a task's epic, a note's links. */
function kindNote(task: Task, items: readonly Task[], archivedEpics: readonly ItemRef[]): string | null {
  if (task.kind === "epic") {
    return `Epic · ${task.progress?.done ?? 0}/${task.progress?.total ?? 0}`;
  }
  if (task.kind === "note") {
    return task.produced.length > 0 ? `Note → ${task.produced.length} item${task.produced.length === 1 ? "" : "s"}` : "Note";
  }
  const epic = epicOf(task, items, archivedEpics);
  return epic ? `in ${epic.key}` : null;
}

/**
 * The title opens the item or toggles its checkbox in selection mode. Context-only epics stay static.
 */
export function TaskRow({ theme, task, project, active, onOpen, selection }: RowProps) {
  const { colors } = theme;
  const { tasks, archivedEpics } = useBoard();
  const assignee = useAssigneeTitle(task.assignee);
  const meta = [task.key, kindNote(task, tasks, archivedEpics), project, assignee ? `→ ${assignee}` : null].filter(Boolean).join(" · ");

  const selected = selection?.checked;
  const disabled = selection && !selection.onToggle;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingRight: 4,
        borderBottomWidth: 1,
        borderRadius: active || selected ? 8 : 0,
        borderColor: active ? colors.accent : colors.border,
        backgroundColor: selected ? tint(colors.accent, "16") : active ? colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole={disabled ? "text" : selection ? "checkbox" : "button"}
        accessibilityLabel={`${task.key}: ${task.title}`}
        accessibilityState={selection?.onToggle ? { checked: selection.checked } : {}}
        disabled={disabled}
        onPress={selection ? selection.onToggle : onOpen}
        style={({ pressed }) => ({
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingVertical: 11,
          paddingLeft: 6,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        {selection?.onToggle ? (
          <Icon name={selected ? "SquareCheckBig" : "Square"} size={18} color={selected ? colors.accent : colors.foregroundMuted} />
        ) : null}
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            style={{ fontSize: 15, lineHeight: 20, fontWeight: task.kind === "epic" ? "600" : "400", color: colors.foreground }}
            numberOfLines={2}
          >
            {task.title}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }} numberOfLines={1}>
            {meta}
          </Text>
        </View>
        {selection ? <StatusBadge theme={theme} task={task} readOnly /> : null}
      </Pressable>
      {selection ? null : <StatusBadge theme={theme} task={task} />}
    </View>
  );
}
