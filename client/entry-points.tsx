import {
  type PluginComposerPillItemProps,
  type PluginNewWorkspaceItemProps,
  type PluginSidebarItemProps,
  useAgent,
  useComposers,
  useNewWorkspace,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Action, ComposerPill, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { paseoProjectIdOf, projectOfPaseo } from "../shared/projects";
import { isUnfinished, OPEN_STATUSES, type Task } from "../shared/tasks";
import { BOARD_SCREEN } from "./board-screen";
import { onNotice } from "./notices";
import { useBoard } from "./store";
import { TaskDialog } from "./task-dialog";
import { statusColor } from "./ui";

/** The sidebar row that opens the board, with the count of tasks waiting in Review. */
export function BoardSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const board = useBoard();
  const review = board.tasks.filter((t) => t.status === "review").length;
  return (
    <SidebarRow
      icon="ListTodo"
      active={currentScreen?.screenId === BOARD_SCREEN}
      onPress={() => openScreen({ screenId: BOARD_SCREEN })}
      trailing={review > 0 ? <ReviewBadge count={review} color={statusColor(theme, "review")} /> : undefined}
    />
  );
}

function ReviewBadge({ count, color }: { count: number; color: string }) {
  return (
    <View
      accessibilityLabel={`${count} task${count === 1 ? "" : "s"} to review`}
      style={{
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9,
        backgroundColor: color,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ fontSize: 11, fontWeight: "700", color: "#FFFFFF" }}>{count}</Text>
    </View>
  );
}

/** How an item is named in a prompt; agents read it with task_read. */
const reference = (task: Task) => `${task.key} ("${task.title}")`;

/**
 * The pill above each agent's composer: the key of the item this session works on, else the
 * project's open-task count (tasks only, not epics or notes); pressing it opens the dialog. The
 * project is the one linked to the workspace's Paseo project; without one the pill is hidden,
 * unless the session holds an item.
 */
export function TasksPill({ workspaceId, agentId, theme, openScreen }: PluginComposerPillItemProps) {
  const paseoProjectId = useWorkspace(workspaceId, (w) => w.projectId);
  const title = useAgent(agentId, (a) => a.title);
  const board = useBoard();
  const [composer] = useComposers({ agentId });
  const [open, setOpen] = useState(false);
  const toast = useToast();
  useEffect(() => onNotice((target, text) => target === agentId && toast.error(text)), [agentId, toast]);
  const session = useMemo(() => ({ agentId, title: title ?? null }), [agentId, title]);
  const assigned = board.tasks.filter((t) => t.assignee?.agentId === agentId && isUnfinished(t));
  const own = projectOfPaseo(board.projects, paseoProjectIdOf(paseoProjectId));
  const project = own.kind === "linked" ? own.project : null;
  if (!project && assigned.length === 0) return null;
  const count = board.tasks.filter((t) => t.projectId === project?.id && t.kind === "task" && OPEN_STATUSES.includes(t.status)).length;
  const first = assigned[0];
  const label = first ? `${first.key}${assigned.length > 1 ? ` +${assigned.length - 1}` : ""}` : count > 0 ? `Tasks ${count}` : "Tasks";
  return (
    <>
      <ComposerPill
        icon={assigned.length > 0 ? "SquareCheckBig" : "ListTodo"}
        label={label}
        title={assigned.length > 0 ? `Working on ${assigned.map((t) => t.key).join(", ")}` : "Add or edit this project's tasks"}
        onPress={() => setOpen(true)}
      />
      <TaskDialog
        theme={theme}
        open={open}
        onOpenChange={setOpen}
        project={project}
        session={session}
        onInsert={composer ? (task) => composer.insertText(reference(task)) : undefined}
        onOpenBoard={() => openScreen({ screenId: BOARD_SCREEN, params: project ? { project: project.id } : {} })}
      />
    </>
  );
}

/**
 * A Tasks field in the New workspace setup, for the task project linked to the chosen Paseo
 * project; hidden while none is chosen or the chosen one has no link.
 */
export function NewWorkspaceTasks({ theme }: PluginNewWorkspaceItemProps) {
  const newWorkspace = useNewWorkspace();
  const board = useBoard();
  const [open, setOpen] = useState(false);
  const own = projectOfPaseo(board.projects, paseoProjectIdOf(newWorkspace.project?.id));
  if (own.kind !== "linked") return null;
  return (
    <>
      <Action title="Tasks" icon="ListTodo" onPress={() => setOpen(true)} />
      <TaskDialog theme={theme} open={open} onOpenChange={setOpen} project={own.project} />
    </>
  );
}
