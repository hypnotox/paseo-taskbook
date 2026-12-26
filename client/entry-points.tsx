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
import { type Project, paseoProjectIdOf, projectOfPaseo } from "../shared/projects";
import { isUnfinished, OPEN_STATUSES, type Task } from "../shared/tasks";
import { effectiveAccessIn, isWidened, listedProjects } from "./access";
import { BOARD_SCREEN } from "./board-screen";
import { onNotice } from "./notices";
import type { LinkableFolder } from "./project-forms";
import { accessFace, entryFace, type FolderEntry, folderEntry } from "./projects";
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

/** Offer linking or restore even when the folder already has access to meta boards. */
function linkableFolder(entry: FolderEntry, name: string, rootPath: string | null): LinkableFolder | undefined {
  if (entry.kind !== "link" && entry.kind !== "archived") return undefined;
  return { paseoProjectId: entry.paseoProjectId, name, rootPath, archived: entry.kind === "archived" ? entry.project : null };
}

/** A folder with accessible boards opens Tasks, including a folder with only meta boards. */
function tasksFace(entry: Exclude<FolderEntry, { kind: "hidden" }>, listed: readonly Project[], tasks: readonly Task[]) {
  const ids = new Set(listed.map((board) => board.id));
  const count = tasks.filter((task) => ids.has(task.projectId) && task.kind === "task" && OPEN_STATUSES.includes(task.status)).length;
  return entryFace(ids.size > 0 && entry.kind !== "project" ? { kind: "session" } : entry, count);
}

/** The active assignment takes precedence over the count of open tasks within reach. */
export function TasksPill({ workspaceId, agentId, theme, host, layout, openScreen }: PluginComposerPillItemProps) {
  const paseoProjectId = useWorkspace(workspaceId, (w) => w.projectId);
  const folderName = useWorkspace(workspaceId, (w) => w.projectDisplayName);
  const rootPath = useWorkspace(workspaceId, (w) => w.projectRootPath);
  const title = useAgent(agentId, (a) => a.title);
  const board = useBoard();
  const [composer] = useComposers({ agentId });
  const [open, setOpen] = useState(false);
  const toast = useToast();
  useEffect(() => onNotice((target, text) => target === agentId && toast.error(text)), [agentId, toast]);
  const session = useMemo(() => ({ agentId, title: title ?? null }), [agentId, title]);
  const assigned = board.tasks.filter((t) => t.assignee?.agentId === agentId && isUnfinished(t));
  const resolution = projectOfPaseo(board.projects, paseoProjectIdOf(paseoProjectId));
  const ownProjectId = resolution.kind === "linked" ? resolution.project.id : null;
  const access = effectiveAccessIn(board.sessionAccess, agentId, resolution, board.projects);
  const entry = folderEntry(resolution, assigned.length, board.status === "ready", isWidened(access, ownProjectId));
  if (entry.kind === "hidden") return null;
  const folder = linkableFolder(entry, folderName ?? "", rootPath);
  const listed = listedProjects(access, resolution, board.projects);
  const first = assigned[0];
  // The item the session works on comes before what its folder offers.
  const shown = first
    ? {
        icon: "SquareCheckBig",
        label: `${first.key}${assigned.length > 1 ? ` +${assigned.length - 1}` : ""}`,
        title: `Working on ${assigned.map((t) => t.key).join(", ")}`,
      }
    : tasksFace(entry, listed, board.tasks);
  const face = accessFace(shown, access, ownProjectId, board.projects);
  return (
    <>
      <ComposerPill icon={face.icon} label={face.label} title={face.title} onPress={() => setOpen(true)} />
      <TaskDialog
        theme={theme}
        layout={layout}
        hostId={host.id}
        open={open}
        onOpenChange={setOpen}
        own={resolution}
        folder={folder}
        session={session}
        onInsert={composer ? (task) => composer.insertText(reference(task)) : undefined}
        onOpenBoard={() => openScreen({ screenId: BOARD_SCREEN, params: ownProjectId ? { project: ownProjectId } : {} })}
      />
    </>
  );
}

/** The chosen folder's boards, using the default access of a new session. */
export function NewWorkspaceTasks({ theme, layout }: PluginNewWorkspaceItemProps) {
  const { project: chosen, host } = useNewWorkspace();
  const board = useBoard();
  const [open, setOpen] = useState(false);
  const resolution = projectOfPaseo(board.projects, paseoProjectIdOf(chosen?.id));
  const entry = folderEntry(resolution, 0, board.status === "ready");
  if (entry.kind === "hidden") return null;
  const folder = linkableFolder(entry, chosen?.name ?? "", null);
  const access = effectiveAccessIn(board.sessionAccess, undefined, resolution, board.projects);
  const listed = listedProjects(access, resolution, board.projects);
  const face = tasksFace(entry, listed, board.tasks);
  // No text beside the field: as a sibling it would become a column of its own in the desktop's row of pickers.
  return (
    <>
      <Action title={face.label} icon={face.icon} onPress={() => setOpen(true)} />
      <TaskDialog theme={theme} layout={layout} hostId={host.id} open={open} onOpenChange={setOpen} own={resolution} folder={folder} />
    </>
  );
}
