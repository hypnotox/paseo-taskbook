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
import { effectiveAccessIn, isWidened } from "./access";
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

/** What the dialog of a pill or a New workspace field is opened with. */
interface DialogTarget {
  project: Project | null;
  folder: LinkableFolder | undefined;
}

/** An entry of a place that shows one. */
type ShownEntry = Exclude<FolderEntry, { kind: "hidden" }>;

/** The dialog for a folder's entry. `name` and `rootPath` are what the place knows of the folder's Paseo project. */
function dialogTarget(entry: ShownEntry, name: string, rootPath: string | null): DialogTarget {
  switch (entry.kind) {
    case "project":
      return { project: entry.project, folder: undefined };
    case "link":
      return { project: null, folder: { paseoProjectId: entry.paseoProjectId, name, rootPath, archived: null } };
    case "archived":
      return { project: null, folder: { paseoProjectId: entry.paseoProjectId, name, rootPath, archived: entry.project } };
    case "session":
      return { project: null, folder: undefined };
    default:
      // A new entry must say here what its dialog shows.
      return entry satisfies never;
  }
}

/**
 * The pill above each agent's composer: the key of the item this session works on, else the
 * project's open-task count (tasks only, not epics or notes); pressing it opens the dialog. The
 * project is the one linked to the workspace's Paseo project. A Paseo project without a link gets
 * a pill that offers linking it, and one linked to an archived project a pill that names it and
 * offers Restore; a folder in no Paseo project gets none, unless the session holds an item or its
 * access reaches beyond its own project (`all`, or added projects), which every pill marks.
 */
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
  const access = effectiveAccessIn(board.sessionAccess, agentId, ownProjectId, board.projects);
  const entry = folderEntry(resolution, assigned.length, board.status === "ready", isWidened(access, ownProjectId));
  if (entry.kind === "hidden") return null;
  const { project, folder } = dialogTarget(entry, folderName ?? "", rootPath);
  const count = board.tasks.filter((t) => t.projectId === project?.id && t.kind === "task" && OPEN_STATUSES.includes(t.status)).length;
  const first = assigned[0];
  // The item the session works on comes before what its folder offers.
  const shown = first
    ? {
        icon: "SquareCheckBig",
        label: `${first.key}${assigned.length > 1 ? ` +${assigned.length - 1}` : ""}`,
        title: `Working on ${assigned.map((t) => t.key).join(", ")}`,
      }
    : entryFace(entry, count);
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
        project={project}
        folder={folder}
        session={session}
        onInsert={composer ? (task) => composer.insertText(reference(task)) : undefined}
        onOpenBoard={() => openScreen({ screenId: BOARD_SCREEN, params: project ? { project: project.id } : {} })}
      />
    </>
  );
}

/**
 * A field in the New workspace setup, for the chosen Paseo project: Tasks with the linked task
 * project's dialog, Link project where it has no link, or the archived project's name where it is
 * linked to one. Hidden while no Paseo project is chosen.
 */
export function NewWorkspaceTasks({ theme, layout }: PluginNewWorkspaceItemProps) {
  const { project: chosen, host } = useNewWorkspace();
  const board = useBoard();
  const [open, setOpen] = useState(false);
  const entry = folderEntry(projectOfPaseo(board.projects, paseoProjectIdOf(chosen?.id)), 0, board.status === "ready");
  if (entry.kind === "hidden") return null;
  const { project, folder } = dialogTarget(entry, chosen?.name ?? "", null);
  const face = entryFace(entry, 0);
  // No text beside the field: as a sibling it would become a column of its own in the desktop's row of pickers.
  return (
    <>
      <Action title={face.label} icon={face.icon} onPress={() => setOpen(true)} />
      <TaskDialog theme={theme} layout={layout} hostId={host.id} open={open} onOpenChange={setOpen} project={project} folder={folder} />
    </>
  );
}
