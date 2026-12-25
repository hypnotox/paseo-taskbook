import { Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { OWN_ONLY, type Project } from "../shared/projects";
import { type Assignee, type ItemStatus, isUnfinished, type Task } from "../shared/tasks";
import { effectiveAccessIn, listedProjects, newItemProject } from "./access";
import { AccessRow } from "./access-row";
import { type LinkableFolder, LinkFolder } from "./project-forms";
import { useBoard } from "./store";
import { TaskEditor } from "./task-editor";
import { TaskRow } from "./task-row";
import { TaskPanel } from "./task-view";
import { Button, Chip, Label, type Theme } from "./ui";

interface DialogProps {
  theme: Theme;
  hostId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  /**
   * The folder's project: new items start in it, and its open tasks are listed. Null for a folder
   * without a task project: the dialog then shows the items the session holds, the projects its
   * access adds, and `folder` when given.
   */
  project: Project | null;
  /**
   * The session's or the chosen folder when it is a Paseo project without a link, or linked to an
   * archived project: the dialog offers linking it, and restoring that project.
   */
  folder?: LinkableFolder | undefined;
  onInsert?: ((task: Task) => void) | undefined;
  onOpenBoard?(): void;
  /**
   * The session the dialog belongs to: its items come first, items can be assigned to it, its
   * Access row sets which projects its agent reaches, and the added projects' open items are listed.
   */
  session?: Assignee | undefined;
}

/** Review first, then In progress, open notes, Todo, Backlog. */
const URGENCY: readonly ItemStatus[] = ["review", "in_progress", "open", "todo", "backlog"];
const byUrgency = (a: Task, b: Task) => URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status);

/**
 * Quick capture: a new task or note for the project, ready to type, above that project's open
 * tasks and epics and those of the projects the session's access adds. Pressing one of them shows
 * it instead, with Edit for the form.
 */
export function TaskDialog({ theme, hostId, open, onOpenChange, project, folder, onInsert, onOpenBoard, session }: DialogProps) {
  const board = useBoard();
  const [editing, setEditing] = useState<number | null>(null);
  const [note, setNote] = useState(false);
  // A new draft remounts the editor empty after each added item.
  const [draftKey, setDraftKey] = useState(0);

  useEffect(() => {
    if (open) setEditing(null);
  }, [open]);

  const projectId = project?.id ?? null;
  const dialogSession = useMemo(() => (session ? { ...session, ownProjectId: projectId } : undefined), [session, projectId]);
  // A session's dialog lists the open items of its added projects too, and creates in the first of them without an own project.
  const access = session ? effectiveAccessIn(board.sessionAccess, session.agentId, projectId, board.projects) : OWN_ONLY;
  const listed = useMemo(() => listedProjects(access, project, board.projects), [access, project, board.projects]);
  const newIn = newItemProject(access, project, board.projects);
  const assigned = useMemo(
    () => (session ? board.tasks.filter((t) => t.assignee?.agentId === session.agentId && isUnfinished(t)).sort(byUrgency) : []),
    [board.tasks, session],
  );
  const openIn = (shown: Project) =>
    board.tasks
      .filter(
        (t) => t.projectId === shown.id && t.kind !== "note" && isUnfinished(t) && !(session && t.assignee?.agentId === session.agentId),
      )
      .sort(byUrgency);
  const task = editing === null ? null : (board.tasks.find((t) => t.id === editing) ?? null);
  const insert = onInsert
    ? (t: Task) => {
        onInsert(t);
        onOpenChange(false);
      }
    : undefined;

  return (
    <Modal title={project ? `Tasks · ${project.name}` : "Tasks"} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {board.status === "error" ? <Text style={{ color: theme.colors.statusDanger }}>{board.error}</Text> : null}
        {session && !task ? <AccessRow theme={theme} session={session} own={project} /> : null}
        {assigned.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Label theme={theme}>{`Assigned to this session · ${assigned.length}`}</Label>
            {assigned.map((t) => (
              <TaskRow
                key={t.id}
                theme={theme}
                task={t}
                project={t.projectId === projectId ? null : t.projectName}
                active={t.id === editing}
                onOpen={() => setEditing(t.id)}
              />
            ))}
          </View>
        ) : null}
        {task || !newIn ? null : (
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
            session={dialogSession}
            onClosed={() => setEditing(null)}
            onBack={() => setEditing(null)}
            onInsert={insert}
          />
        ) : newIn ? (
          <TaskEditor
            key={`draft-${newIn.id}-${note ? "note" : "task"}-${draftKey}`}
            theme={theme}
            projects={board.projects}
            target={{ projectId: newIn.id, note }}
            heading={note ? "New note" : "New task"}
            session={dialogSession}
            onDone={() => setDraftKey((k) => k + 1)}
          />
        ) : null}
        {listed.map((shown) => {
          const items = openIn(shown);
          return (
            <View key={shown.id} style={{ gap: 6 }}>
              <Label theme={theme}>
                {items.length === 0
                  ? `No ${assigned.length > 0 ? "other " : ""}open tasks in ${shown.name}`
                  : `${assigned.length > 0 ? "Other open" : "Open"} in ${shown.name} · ${items.length}`}
              </Label>
              {items.map((t) => (
                <TaskRow key={t.id} theme={theme} task={t} project={null} active={t.id === editing} onOpen={() => setEditing(t.id)} />
              ))}
            </View>
          );
        })}
        {project ? null : folder ? (
          <LinkFolder key={folder.paseoProjectId} hostId={hostId} theme={theme} projects={board.projects} folder={folder} />
        ) : listed.length === 0 ? (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>This session's folder has no task project.</Text>
        ) : null}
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
