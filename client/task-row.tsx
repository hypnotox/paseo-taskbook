import { useAgent } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useState } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { type Assignee, epicOf, type ItemRef, type ItemStatus, STATUS_LABEL, statusesOf, type Task } from "../shared/tasks";
import { updateTask, useBoard } from "./store";
import { StatusChip, statusColor, type Theme, tint } from "./ui";

interface RowProps {
  theme: Theme;
  task: Task;
  /** The project's name, shown in the meta line; null to leave it out. */
  project: string | null;
  active?: boolean;
  onOpen(): void;
}

/** The session's current title when this client knows it, else the one saved with the task. */
export function useAssigneeTitle(assignee: Assignee | null): string | null {
  const live = useAgent(assignee?.agentId ?? "", (agent) => agent.title);
  if (!assignee) return null;
  return live || assignee.title || "untitled session";
}

/** Below this width the "Move to" label is left out, so more statuses fit on one line. */
const NARROW = 480;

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
 * One item: the status badge on the right lists the other statuses to move it to; pressing the
 * rest of the row opens the item. An epic's title is bold, and its meta line shows its progress.
 */
export function TaskRow({ theme, task, project, active, onOpen }: RowProps) {
  const { colors } = theme;
  const { tasks, archivedEpics } = useBoard();
  const [picking, setPicking] = useState(false);
  const moveTask = useMove(task);
  const assignee = useAssigneeTitle(task.assignee);
  const meta = [task.key, kindNote(task, tasks, archivedEpics), project, assignee ? `→ ${assignee}` : null].filter(Boolean).join(" · ");

  const move = (status: ItemStatus) => {
    setPicking(false);
    moveTask(status);
  };

  return (
    <View
      style={{
        borderRadius: active || picking ? 8 : 0,
        borderBottomWidth: 1,
        borderColor: active || picking ? colors.accent : colors.border,
        backgroundColor: active || picking ? colors.surface2 : "transparent",
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${task.key}: ${task.title}`}
          onPress={onOpen}
          style={({ pressed }) => ({
            flex: 1,
            gap: 2,
            paddingVertical: 11,
            paddingLeft: 6,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Text
            style={{ fontSize: 15, lineHeight: 20, fontWeight: task.kind === "epic" ? "600" : "400", color: colors.foreground }}
            numberOfLines={2}
          >
            {task.title}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }} numberOfLines={1}>
            {meta}
          </Text>
        </Pressable>
        {/* An archived item is read-only: its badge shows the status and changes nothing. */}
        <StatusBadge
          theme={theme}
          status={task.status}
          open={picking}
          onPress={task.archivedAt === null ? () => setPicking(!picking) : undefined}
        />
      </View>
      {picking ? (
        <View style={{ paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
          <MoveTo theme={theme} task={task} onMove={move} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * The item's status as a tinted pill. With `onPress` it has a chevron, and pressing it opens or
 * closes the statuses to move to; without, it only shows the status, as for an archived item.
 */
export function StatusBadge(props: { theme: Theme; status: ItemStatus; open: boolean; onPress: (() => void) | undefined }) {
  const { theme, status, open, onPress } = props;
  const { colors } = theme;
  const color = statusColor(theme, status);
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : "text"}
      accessibilityLabel={`Status: ${STATUS_LABEL[status]}${onPress ? ". Change status" : ""}`}
      accessibilityState={onPress ? { expanded: open } : {}}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", opacity: pressed ? 0.7 : 1 })}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 8,
          backgroundColor: tint(color, open ? "40" : "1A"),
        }}
      >
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
        <Text style={{ fontSize: 12, color: colors.foreground }}>{STATUS_LABEL[status]}</Text>
        {onPress ? <Icon name={open ? "ChevronUp" : "ChevronDown"} size={12} color={colors.foregroundMuted} /> : null}
      </View>
    </Pressable>
  );
}

/** The statuses other than the item's own, each moving it there. */
export function MoveTo({ theme, task, onMove }: { theme: Theme; task: Task; onMove(status: ItemStatus): void }) {
  const narrow = useWindowDimensions().width < NARROW;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {narrow ? null : <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, marginRight: 2 }}>Move to</Text>}
      {statusesOf(task.kind)
        .filter((s) => s !== task.status)
        .map((s) => (
          <StatusChip key={s} theme={theme} status={s} label={`Move to ${STATUS_LABEL[s]}`} onPress={() => onMove(s)} />
        ))}
    </View>
  );
}

/** Moves the item to another status at once; a failure shows as a toast. */
export function useMove(task: Task): (status: ItemStatus) => void {
  const toast = useToast();
  return (status) => {
    updateTask(task.id, { status }).catch((err: unknown) => toast.error(`Moving ${task.key} failed: ${errorMessage(err)}`));
  };
}
