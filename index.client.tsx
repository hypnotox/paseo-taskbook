import { defineAttachmentSource } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { runBoardCommand } from "./client/board-command";
import { BOARD_SCREEN, BoardScreen } from "./client/board-screen";
import { BoardSidebarItem, NewWorkspaceTasks, TasksPill } from "./client/entry-points";
import { TaskbookSettingsScreen } from "./client/settings-screen";
import { startStore } from "./client/store";
import { runTaskCommand } from "./client/task-command";
import { attachSearchRpc } from "./shared/attach";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    startStore(client),
    client.addScreen({ id: BOARD_SCREEN, title: "Tasks", Component: BoardScreen }),
    client.addSettingsScreen({ id: "taskbook", title: "Taskbook", icon: "ListTodo", Component: TaskbookSettingsScreen }),
    client.addSidebarHeaderItem({ id: "tasks", title: "Tasks", Component: BoardSidebarItem }),
    client.addComposerPillItem({ id: "tasks", title: "Tasks", Component: TasksPill }),
    client.addNewWorkspaceItem({ id: "tasks", Component: NewWorkspaceTasks }),
    // `+` → "Attach task or note": the agent gets the ticket with how to run or ingest it.
    client.addAttachmentSource(
      defineAttachmentSource({
        id: "items",
        title: "task or note",
        icon: "ListTodo",
        pickerTitle: "Attach a task, epic or note",
        searchPlaceholder: "Key or words",
        search: attachSearchRpc,
      }),
    ),
    client.addSlashCommand({
      name: "ptask",
      context: "agent",
      description: "Assign a task, epic or note to this session and send the agent the whole ticket",
      argumentHint: "<HL-12 | HL-n3> [instructions]",
      onSubmit: runTaskCommand,
    }),
    client.addSlashCommand({
      name: "pboard",
      context: "agent",
      description:
        "Choose boards for this session's agent. Use own for the project board, default for folder access, all for every board, or keys to add to the project board.",
      argumentHint: "<own | default | all | KEY…>",
      onSubmit: runBoardCommand,
    }),
    client.addCommandCenterItem({
      id: "open-board",
      title: "Open task board",
      icon: "ListTodo",
      keywords: ["tasks", "todo", "kanban", "ideas", "epics"],
      context: "global",
      onSelect: (context) => context.openScreen({ screenId: BOARD_SCREEN }),
    }),
    client.addCommandCenterItem({
      id: "new-note",
      title: "New note",
      icon: "StickyNote",
      keywords: ["note", "idea", "braindump", "capture", "tasks"],
      context: "global",
      // A new `compose` value each time, so the board opens a new note even when it is already open.
      onSelect: (context) => context.openScreen({ screenId: BOARD_SCREEN, params: { view: "notes", compose: String(Date.now()) } }),
    }),
  ];
  return () => {
    for (const cleanup of cleanups.reverse()) cleanup();
  };
}
