import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import { OWN_ONLY, type Project } from "../shared/projects";
import type { Assignee, Task } from "../shared/tasks";
import { effectiveAccessIn, listedProjects, newItemProject } from "./access";
import { AccessRow } from "./access-row";
import { dialogItems } from "./dialog-items";
import { type LinkableFolder, LinkFolder } from "./project-forms";
import { DialogMenu, type MenuProps, StatusMenuLayer } from "./status-dropdown";
import { useBoard } from "./store";
import { TaskEditor } from "./task-editor";
import { TaskRow } from "./task-row";
import { TaskPanel } from "./task-view";
import { Button, Chip, inputStyle, Label, type Theme } from "./ui";

interface DialogProps {
  theme: Theme;
  layout: PluginHostProps["layout"];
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

/** The pill and New workspace share one dialog. Closing it flushes the draft and resets navigation. */
export function TaskDialog(props: DialogProps) {
  const [note, setNote] = useState(false);
  return <DialogFrame {...props}>{props.open ? <DialogBody {...props} note={note} setNote={setNote} /> : null}</DialogFrame>;
}

/** Updating the floating menu leaves its trigger in the same mounted children. */
function DialogFrame({ open, onOpenChange, project, layout, children }: DialogProps & { children: ReactNode }) {
  const [menu, setMenu] = useState<MenuProps | null>(null);
  const changeOpen = (next: boolean) => {
    // A compact sheet can already be dismissed when Paseo reports the change.
    if (!next && menu && !layout.compact && layout.platform === "web") return menu.close();
    onOpenChange(next);
  };
  return (
    <Modal title={project ? `Tasks · ${project.name}` : "Tasks"} open={open} onOpenChange={changeOpen}>
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
        <DialogMenu.Provider value={setMenu}>{children}</DialogMenu.Provider>
        {menu ? <StatusMenuLayer {...menu} /> : null}
      </Modal.Content>
    </Modal>
  );
}

function DialogBody({
  theme,
  hostId,
  onOpenChange,
  project,
  folder,
  onInsert,
  onOpenBoard,
  session,
  note,
  setNote,
}: DialogProps & { note: boolean; setNote(note: boolean): void }) {
  const board = useBoard();
  const narrow = useWindowDimensions().width < 360;
  const [detail, setDetail] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [draftKey, setDraftKey] = useState(0);
  const projectId = project?.id ?? null;
  const access = session ? effectiveAccessIn(board.sessionAccess, session.agentId, projectId, board.projects) : OWN_ONLY;
  const listed = useMemo(() => listedProjects(access, project, board.projects), [access, project, board.projects]);
  const newIn = newItemProject(access, project, board.projects);
  const agentId = session?.agentId;
  const { assigned, groups } = useMemo(() => dialogItems(board.tasks, agentId, listed, query), [board.tasks, agentId, listed, query]);
  const task = detail === null ? null : board.tasks.find((item) => item.id === detail);
  // An archived or deleted item leaves the pushed board. Restoring it should not reopen its detail.
  useEffect(() => {
    if (detail !== null && !task) setDetail(null);
  }, [detail, task]);
  const back = () => setDetail((current) => (current === detail ? null : current));
  const row = (item: Task, project: string | null) => (
    <TaskRow key={item.id} theme={theme} task={item} project={project} onOpen={() => setDetail(item.id)} />
  );
  const muted = { fontSize: 14, color: theme.colors.foregroundMuted };
  const page = { padding: 16, gap: 12 };

  return (
    <>
      {board.status === "error" ? <Text style={{ color: theme.colors.statusDanger }}>{board.error}</Text> : null}
      {/* Keep the draft, search and scroll position while the detail has its own scroll view. */}
      <ScrollView style={{ display: task ? "none" : "flex" }} keyboardShouldPersistTaps="handled" contentContainerStyle={page}>
        {newIn || onOpenBoard ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            {newIn ? (
              <>
                <Chip theme={theme} icon="Plus" label={narrow ? "Task" : "New task"} selected={!note} onPress={() => setNote(false)} />
                <Chip theme={theme} icon="StickyNote" label={narrow ? "Note" : "New note"} selected={note} onPress={() => setNote(true)} />
              </>
            ) : null}
            {onOpenBoard ? (
              <View style={{ marginLeft: "auto" }}>
                <Button
                  theme={theme}
                  icon="ListTodo"
                  label="Board"
                  onPress={() => {
                    onOpenChange(false);
                    onOpenBoard();
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {newIn ? (
          <TaskEditor
            key={`${newIn.id}-${note ? "note" : "task"}-${draftKey}`}
            theme={theme}
            projects={board.projects}
            target={{ projectId: newIn.id, note }}
            onDone={() => setDraftKey((k) => k + 1)}
          />
        ) : null}
        {session ? <AccessRow theme={theme} session={session} own={project} /> : null}
        {project ? null : folder ? (
          <LinkFolder key={folder.paseoProjectId} hostId={hostId} theme={theme} projects={board.projects} folder={folder} />
        ) : listed.length === 0 ? (
          <Text style={muted}>This session's folder has no task project.</Text>
        ) : null}
        {query || assigned.length + groups.length > 0 ? (
          <TextInput
            accessibilityLabel="Search listed items"
            value={query}
            onChangeText={setQuery}
            placeholder="Search listed items"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={inputStyle(theme)}
          />
        ) : null}
        {assigned.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Label theme={theme}>{`Assigned to this session · ${assigned.length}`}</Label>
            {assigned.map((item) => row(item, item.projectId === projectId ? null : item.projectName))}
          </View>
        ) : null}
        {groups.map(({ project: shown, items }) => (
          <View key={shown.id} style={{ gap: 6 }}>
            <Label theme={theme}>{`${assigned.length > 0 ? "Other open" : "Open"} in ${shown.name} · ${items.length}`}</Label>
            {items.map((item) => row(item, null))}
          </View>
        ))}
        {assigned.length + groups.length === 0 && (query || listed.length > 0) ? (
          <Text style={muted}>{query.trim() ? "No matching items" : "No open tasks"}</Text>
        ) : null}
      </ScrollView>
      {task ? (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={page}>
          <TaskPanel
            key={task.id}
            theme={theme}
            projects={board.projects}
            task={task}
            editHeading={`Editing ${task.key}`}
            session={session ? { ...session, ownProjectId: projectId } : undefined}
            onClosed={back}
            onBack={back}
            onInsert={
              onInsert
                ? (item) => {
                    onInsert(item);
                    onOpenChange(false);
                  }
                : undefined
            }
          />
        </ScrollView>
      ) : null}
    </>
  );
}
