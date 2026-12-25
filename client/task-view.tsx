import { Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Project } from "../shared/projects";
import { epicOf, KIND_LABEL, sourcesOf, type Task } from "../shared/tasks";
import type { DialogSession } from "./access";
import { AttachmentsSection, isImage } from "./attachments";
import { restoreFrom } from "./drafts";
import { ImageViewer } from "./image-viewer";
import { archiveTask, clearDraft, deleteTask, loadDraft, restoreTask, useBoard } from "./store";
import { AssigneeLine, EpicProgress, History, TaskEditor, useItemsAround, when } from "./task-editor";
import { MoveTo, StatusBadge, useMove } from "./task-row";
import { Button, Label, type Theme } from "./ui";

interface PanelProps {
  theme: Theme;
  projects: readonly Project[];
  /** The item as it is now; the panel follows changes made elsewhere. */
  task: Task;
  /** The session the panel was opened from; offers to assign the item to it. */
  session?: DialogSession | undefined;
  /** Puts a reference to the item into the agent's prompt. */
  onInsert?: ((task: Task) => void) | undefined;
  /** Shown above the editor's title field; "Title" when absent. */
  editHeading?: string;
  /** The item was deleted. */
  onClosed(): void;
  /** Return to the item list. */
  onBack(): void;
  /** Editors and image viewers need the full board width. */
  onFocusChange?: (focused: boolean) => void;
}

type Mode = { kind: "view" } | { kind: "edit" } | { kind: "image"; id: number };

/**
 * An existing item: shown read-only first, with Edit for the full form and an image viewer for its
 * pictures. Save and Cancel in the form come back here. An archived item has the view only.
 */
export function TaskPanel({ theme, projects, task, session, onInsert, editHeading, onClosed, onBack, onFocusChange }: PanelProps) {
  const [mode, setMode] = useState<Mode>({ kind: "view" });
  useLayoutEffect(() => onFocusChange?.(mode.kind !== "view"), [mode.kind, onFocusChange]);
  const toView = () => setMode({ kind: "view" });
  const archived = task.archivedAt !== null;
  // An item archived while it was edited goes back to its view, and stays there once restored. The
  // closing editor keeps its text as a draft.
  useEffect(() => {
    if (archived) setMode((current) => (current.kind === "edit" ? { kind: "view" } : current));
  }, [archived]);
  if (mode.kind === "edit" && !archived) {
    return (
      <TaskEditor
        key={`task-${task.id}`}
        theme={theme}
        projects={projects}
        target={task}
        heading={editHeading}
        session={session}
        onInsert={onInsert}
        onDone={(saved) => (saved ? toView() : onClosed())}
        onCancel={toView}
      />
    );
  }
  if (mode.kind === "image") {
    return <ImageViewer theme={theme} images={task.attachments.filter(isImage)} startId={mode.id} onClose={toView} />;
  }
  return (
    <TaskView
      theme={theme}
      task={task}
      session={session}
      onInsert={onInsert}
      onBack={onBack}
      onDeleted={onClosed}
      onEdit={() => setMode({ kind: "edit" })}
      onOpenImage={(id) => setMode({ kind: "image", id })}
    />
  );
}

/** Whether the item has an unsaved draft that differs from it; rechecked when the item changes. */
function useDraftPending(task: Task): [boolean, () => void] {
  const [pending, setPending] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the item's id and last change; the object changes identity on each board push.
  useEffect(() => {
    let live = true;
    void loadDraft({ taskId: task.id }).then((draft) => {
      if (live) setPending(!!restoreFrom(draft, task));
    });
    return () => {
      live = false;
    };
  }, [task.id, task.updatedAt]);
  const discard = () => {
    void clearDraft({ taskId: task.id });
    setPending(false);
  };
  return [pending, discard];
}

/** A labelled line of the view, such as the project or the epic. */
function Fact({ theme, label, children }: { theme: Theme; label: string; children: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: 8, alignItems: "baseline" }}>
      <Text style={{ width: 64, fontSize: 12, fontWeight: "600", color: theme.colors.foregroundMuted }}>{label}</Text>
      <Text style={{ flex: 1, fontSize: 13, color: theme.colors.foreground }}>{children}</Text>
    </View>
  );
}

/**
 * The item read-only, showing only what is filled in; the status changes from its badge, and
 * Archive takes it off the board. An archived item changes nowhere: its view offers Restore and
 * Delete only.
 */
function TaskView(props: {
  theme: Theme;
  task: Task;
  session?: DialogSession | undefined;
  onInsert?: ((task: Task) => void) | undefined;
  onBack(): void;
  onDeleted(): void;
  onEdit(): void;
  onOpenImage(id: number): void;
}) {
  const { theme, task, session, onInsert } = props;
  const { colors } = theme;
  const { archivedEpics } = useBoard();
  const items = useItemsAround(task);
  const move = useMove(task);
  const [picking, setPicking] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [draftPending, discardDraft] = useDraftPending(task);
  const toast = useToast();
  const archived = task.archivedAt !== null;
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const failed = (what: string) => (err: unknown) => toast.error(`${what} ${task.key} failed: ${errorMessage(err)}`);
  const restore = () => {
    setBusy(true);
    setConfirmDelete(false);
    restoreTask(task.id)
      .then((restored) => toast.show(`Restored ${restored.key}`, { variant: "success" }))
      .catch(failed("Restoring"))
      .finally(() => setBusy(false));
  };
  const archive = () => {
    setBusy(true);
    archiveTask(task.id)
      .then((done) => toast.show(`Archived ${done.key}`, { variant: "success" }))
      .catch(failed("Archiving"))
      .finally(() => setBusy(false));
  };
  const remove = () => {
    if (!confirmDelete) return setConfirmDelete(true);
    // The daemon drops the item's draft with it.
    deleteTask(task.id)
      .then(() => {
        toast.show(`Deleted ${task.key}`);
        props.onDeleted();
      })
      .catch(failed("Deleting"));
  };

  const epic = task.kind === "task" ? epicOf(task, items, archivedEpics) : null;
  const produced = task.produced.flatMap((id) => items.filter((item) => item.id === id));
  const sources = sourcesOf(task, items);
  const description = task.description.trim();

  return (
    <View style={{ gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Button theme={theme} icon="ArrowLeft" label="Back" onPress={props.onBack} />
        {!archived && !draftPending ? <Button theme={theme} kind="primary" icon="Pencil" label="Edit" onPress={props.onEdit} /> : null}
      </View>
      {draftPending && !archived ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, flexShrink: 1 }}>Unsaved draft</Text>
          <Button theme={theme} icon="Pencil" label="Continue editing" onPress={props.onEdit} />
          <Button theme={theme} icon="RotateCcw" label="Discard" onPress={discardDraft} />
        </View>
      ) : null}
      {task.archivedAt ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, flexShrink: 1 }}>
            {`Archived ${when(task.archivedAt)}. It is read-only until you restore it.`}
          </Text>
          <Button theme={theme} icon="ArchiveRestore" label="Restore" disabled={busy} onPress={restore} />
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <StatusBadge theme={theme} status={task.status} open={picking} onPress={archived ? undefined : () => setPicking(!picking)} />
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{`${task.key} · ${KIND_LABEL[task.kind]}`}</Text>
        </View>
        {picking && !archived ? (
          <MoveTo
            theme={theme}
            task={task}
            onMove={(status) => {
              setPicking(false);
              move(status);
            }}
          />
        ) : null}
        <Text selectable style={{ fontSize: 18, fontWeight: task.kind === "epic" ? "700" : "600", color: colors.foreground }}>
          {task.title}
        </Text>
      </View>

      <View style={{ gap: 4 }}>
        <Fact theme={theme} label="Project">
          {task.projectName}
        </Fact>
        {epic ? <Fact theme={theme} label="Epic">{`${epic.key} · ${epic.title}`}</Fact> : null}
        {sources.length > 0 ? (
          <Fact theme={theme} label="From">
            {sources.map((note) => `${note.key} · ${note.title}`).join("\n")}
          </Fact>
        ) : null}
      </View>

      {description ? <Markdown>{task.description}</Markdown> : null}

      {task.attachments.length > 0 ? (
        <AttachmentsSection theme={theme} task={task} onOpenImage={(attachment) => props.onOpenImage(attachment.id)} />
      ) : null}

      {task.kind === "epic" ? <EpicProgress theme={theme} epic={task} /> : null}
      {produced.length > 0 ? (
        <View>
          <Label theme={theme}>Produced</Label>
          <View style={{ gap: 4 }}>
            {produced.map((item) => (
              <Text key={item.id} style={{ fontSize: 13, color: colors.foreground }} numberOfLines={1}>
                {`${item.key} · ${item.title}`}
              </Text>
            ))}
          </View>
        </View>
      ) : null}
      {task.assignee || (session && !archived) ? <AssigneeLine theme={theme} task={task} session={session} readOnly={archived} /> : null}

      {archived ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <View style={{ flex: 1 }} />
          <Button
            theme={theme}
            kind={confirmDelete ? "danger" : "plain"}
            icon="Trash2"
            label={confirmDelete ? "Really delete?" : "Delete"}
            onPress={remove}
          />
        </View>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <View style={{ flex: 1 }} />
          {onInsert ? <Button theme={theme} icon="TextCursorInput" label="Insert in prompt" onPress={() => onInsert(task)} /> : null}
          <Button theme={theme} icon="Archive" label="Archive" disabled={busy} onPress={archive} />
        </View>
      )}

      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showHistory }}
          onPress={() => setShowHistory(!showHistory)}
          style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", minHeight: 40 }}
        >
          <Icon name={showHistory ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>History</Text>
        </Pressable>
        {showHistory ? (
          <View style={{ marginTop: 8 }}>
            <History theme={theme} task={task} items={items} session={session} unlabelled />
          </View>
        ) : null}
      </View>
    </View>
  );
}
