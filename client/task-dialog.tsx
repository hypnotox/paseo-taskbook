import { Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { type Assignee, type ItemStatus, type Task, isUnfinished } from "../shared/tasks";
import { projectLabel, refreshProjects, useBoard } from "./store";
import { TaskEditor } from "./task-editor";
import { TaskPanel } from "./task-view";
import { TaskRow } from "./task-row";
import { Button, Chip, Label, type Theme } from "./ui";

interface DialogProps {
  theme: Theme;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** The project new items start in and whose open tasks are listed; null for global. */
  projectId: string | null;
  onInsert?(task: Task): void;
  onOpenBoard?(): void;
  /** The session the dialog belongs to: its items come first, and items can be assigned to it. */
  session?: Assignee;
}

/** Review first, then In progress, open notes, Todo, Backlog. */
const URGENCY: readonly ItemStatus[] = ["review", "in_progress", "open", "todo", "backlog"];
export const byUrgency = (a: Task, b: Task) => URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status);

/**
 * Quick capture: a new task or note for the project, ready to type, above that project's open
 * tasks and epics. Pressing one of them shows it instead, with Edit for the form.
 */
export function TaskDialog({ theme, open, onOpenChange, projectId, onInsert, onOpenBoard, session }: DialogProps) {
  const board = useBoard();
  const [editing, setEditing] = useState<number | null>(null);
  const [note, setNote] = useState(false);
  // A new draft remounts the editor empty after each added item.
  const [draftKey, setDraftKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    setEditing(null);
    void refreshProjects();
  }, [open]);

  const projectName = projectId ? (board.projects.find((p) => p.id === projectId)?.name ?? "this project") : "Global";
  const assigned = useMemo(
    () =>
      session
        ? board.tasks.filter((t) => t.assignee?.agentId === session.agentId && isUnfinished(t)).sort(byUrgency)
        : [],
    [board.tasks, session],
  );
  const openTasks = useMemo(
    () =>
      board.tasks
        .filter(
          (t) =>
            t.projectId === projectId &&
            t.kind !== "note" &&
            isUnfinished(t) &&
            !(session && t.assignee?.agentId === session.agentId),
        )
        .sort(byUrgency),
    [board.tasks, projectId, session],
  );
  const task = editing === null ? null : (board.tasks.find((t) => t.id === editing) ?? null);
  const insert = onInsert
    ? (t: Task) => {
        onInsert(t);
        onOpenChange(false);
      }
    : undefined;

  return (
    <Modal title={`Tasks · ${projectName}`} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {board.status === "error" ? (
          <Text style={{ color: theme.colors.statusDanger }}>{board.error}</Text>
        ) : null}
        {assigned.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Label theme={theme}>{`Assigned to this session · ${assigned.length}`}</Label>
            {assigned.map((t) => (
              <TaskRow
                key={t.id}
                theme={theme}
                task={t}
                project={t.projectId === projectId ? null : projectLabel(board.projects, t)}
                active={t.id === editing}
                onOpen={() => setEditing(t.id)}
              />
            ))}
          </View>
        ) : null}
        {task ? null : (
          <View style={{ flexDirection: "row", gap: 6 }}>
            <Chip theme={theme} icon="Plus" label="New task" selected={!note} onPress={() => setNote(false)} />
            <Chip theme={theme} icon="StickyNote" label="New note" selected={note} onPress={() => setNote(true)} />
          </View>
        )}
        {task ? (
          <TaskPanel
            key={`task-${task.id}`}
            theme={theme}
            projects={board.projects}
            task={task}
            editHeading={`Editing ${task.key}`}
            session={session}
            onClosed={() => setEditing(null)}
            onBack={() => setEditing(null)}
            onInsert={insert}
          />
        ) : (
          <TaskEditor
            key={`draft-${note ? "note" : "task"}-${draftKey}`}
            theme={theme}
            projects={board.projects}
            target={{ projectId, note }}
            heading={note ? "New note" : "New task"}
            session={session}
            onDone={() => setDraftKey((k) => k + 1)}
          />
        )}
        <View style={{ gap: 6 }}>
          <Label theme={theme}>
            {openTasks.length === 0
              ? `No ${assigned.length > 0 ? "other " : ""}open tasks in ${projectName}`
              : `${assigned.length > 0 ? "Other open" : "Open"} in ${projectName} · ${openTasks.length}`}
          </Label>
          {openTasks.map((t) => (
            <TaskRow key={t.id} theme={theme} task={t} project={null} active={t.id === editing} onOpen={() => setEditing(t.id)} />
          ))}
        </View>
        {onOpenBoard ? (
          <View style={{ flexDirection: "row" }}>
            <Button
              theme={theme}
              icon="ListTodo"
              label="Open task board"
              onPress={() => {
                onOpenChange(false);
                onOpenBoard();
              }}
            />
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
