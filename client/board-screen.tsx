import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type Board,
  boardIdOf,
  formatKey,
  type ItemStatus,
  isUnfinished,
  KIND_LABEL,
  matchesText,
  STATUS_LABEL,
  type Task,
} from "../shared/tasks";
import { type ArchivedItems, useArchived } from "./archived";
import type { NewTask } from "./drafts";
import { getTask, projectLabel, refreshProjects, setBoardKey, useBoard } from "./store";
import { TaskEditor } from "./task-editor";
import { TaskRow } from "./task-row";
import { TaskPanel } from "./task-view";
import { Button, Chip, inputStyle, statusColor, type Theme } from "./ui";

export const BOARD_SCREEN = "board";

/**
 * Screen params: `project` is a project id, `global`, or absent for every project; `view` is
 * `tasks` or `notes`; a new `compose` value opens a new note, for the Command Center's New note.
 * The `archived` view lists archived items of every kind, loaded from the daemon on demand.
 */
const GLOBAL = "global";
type BoardView = "tasks" | "notes" | "archived";
type Grouping = "status" | "epic";

/** Task sections top to bottom: what waits for the user, then current work. */
const TASK_SECTIONS: readonly ItemStatus[] = ["review", "in_progress", "todo", "backlog", "done", "cancelled"];
const NOTE_SECTIONS: readonly ItemStatus[] = ["open", "processed", "discarded"];
/** Sections that start collapsed: finished work and notes dealt with. */
const CLOSED_AT_START: readonly ItemStatus[] = ["done", "cancelled", "processed", "discarded"];
/** Keeps rows readable on wide windows. */
const MAX_WIDTH = 860;
/** The collapse chevron beside an epic; its tasks are indented by as much. */
const CHEVRON = 22;

const byStatusOrder = (a: Task, b: Task) => TASK_SECTIONS.indexOf(a.status) - TASK_SECTIONS.indexOf(b.status);

export function BoardScreen({ theme, layout, params }: PluginScreenProps) {
  const board = useBoard();
  const [project, setProject] = useState<string | null>(params.project ?? null);
  const [view, setView] = useState<BoardView>(params.view === "notes" ? "notes" : "tasks");
  const [grouping, setGrouping] = useState<Grouping>("status");
  const [query, setQuery] = useState("");
  // Sections the user opened or closed, against their default.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<Task | NewTask | null>(null);
  const toast = useToast();
  const { colors } = theme;

  useEffect(() => {
    void refreshProjects();
  }, []);
  useEffect(() => setProject(params.project ?? null), [params.project]);
  useEffect(() => {
    if (params.view === "notes" || params.view === "tasks") setView(params.view);
  }, [params.view]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new compose request opens the new note; a later project change must not.
  useEffect(() => {
    if (!params.compose) return;
    setView("notes");
    setEditing({ projectId: params.project && params.project !== GLOBAL ? params.project : null, note: true });
  }, [params.compose]);

  const archived = useArchived(view === "archived", query, project, board.tasks);

  // Projects that have items in this view, plus the filtered one, so the filter row stays short.
  const projectChips = useMemo(() => {
    const places: readonly Pick<Task, "projectId" | "projectName">[] =
      view === "archived" ? archived.projects.map((p) => ({ projectId: p.id, projectName: p.name })) : board.tasks;
    const ids = new Set(places.flatMap((t) => (t.projectId ? [t.projectId] : [])));
    if (project && project !== GLOBAL) ids.add(project);
    return [...ids]
      .map((id) => ({
        id,
        name: projectLabel(board.projects, places.find((t) => t.projectId === id) ?? { projectId: id, projectName: null }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [view, archived.projects, board.tasks, board.projects, project]);

  const inProject = useMemo(
    () => board.tasks.filter((t) => (project === null ? true : project === GLOBAL ? t.projectId === null : t.projectId === project)),
    [board.tasks, project],
  );
  const ofView = useMemo(() => inProject.filter((t) => (view === "notes" ? t.kind === "note" : t.kind !== "note")), [inProject, view]);
  const shown = useMemo(() => ofView.filter((t) => matchesText(t, query)), [ofView, query]);
  const openNotes = inProject.filter((t) => t.kind === "note" && isUnfinished(t)).length;

  const isOpen = (id: string, byDefault: boolean) => (toggled.has(id) ? !byDefault : byDefault);
  const toggle = (id: string) => {
    const next = new Set(toggled);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setToggled(next);
  };

  const newTask: NewTask = { projectId: project && project !== GLOBAL ? project : null };
  // An archived item is not on the board: it comes from the loaded archive, or as it was last read.
  const openItem = editing && "id" in editing ? editing : null;
  const editingTask = openItem
    ? (board.tasks.find((t) => t.id === openItem.id) ?? archived.items.find((t) => t.id === openItem.id) ?? openItem)
    : null;
  // An item that left the board while open was archived or deleted elsewhere: ask the daemon which.
  // Until it answers, the editor stays on the item as it was opened.
  const left =
    openItem && openItem.archivedAt === null && board.status === "ready" && !board.tasks.some((t) => t.id === openItem.id)
      ? openItem
      : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asks once per item that left the board, not on every render.
  useEffect(() => {
    if (!left) return;
    let live = true;
    getTask(left.id)
      .then((now) => {
        if (!live) return;
        if (now) return setEditing(now);
        toast.show(`${left.key} was deleted`);
        setEditing(null);
      })
      .catch((err: unknown) => console.warn(`[taskbook] reading ${left.key} failed: ${err instanceof Error ? err.message : String(err)}`));
    return () => {
      live = false;
    };
  }, [left?.id]);
  const newNote = !!editing && !("id" in editing) && !!editing.note;
  const pad = layout.compact ? 12 : 20;
  const rowProps = (task: Task) => ({
    theme,
    task,
    project: project === null ? projectLabel(board.projects, task) : null,
    onOpen: () => setEditing(task),
  });

  const statusSections = (statuses: readonly ItemStatus[]) =>
    statuses.map((status) => {
      const tasks = shown.filter((t) => t.status === status);
      const open = isOpen(status, !CLOSED_AT_START.includes(status));
      return (
        <View key={status} style={{ gap: 6, marginTop: 6 }}>
          <SectionHeader
            theme={theme}
            label={STATUS_LABEL[status]}
            color={statusColor(theme, status)}
            count={tasks.length}
            open={open}
            onPress={() => toggle(status)}
          />
          {open ? tasks.map((task) => <TaskRow key={task.id} {...rowProps(task)} />) : null}
        </View>
      );
    });

  const epicGroups = () => {
    const epics = ofView
      .filter((t) => t.kind === "epic")
      .sort((a, b) => byStatusOrder(a, b) || a.key.localeCompare(b.key, undefined, { numeric: true }));
    // A task whose epic is archived (or on no board shown) counts as one without an epic.
    const listed = new Set(epics.map((epic) => epic.id));
    const loose = shown.filter((t) => t.kind === "task" && (t.parentId === null || !listed.has(t.parentId))).sort(byStatusOrder);
    const looseOpen = isOpen("no-epic", true);
    return [
      ...epics.flatMap((epic) => {
        const tasks = shown.filter((t) => t.parentId === epic.id).sort(byStatusOrder);
        // A search shows the epics it matches and those with matching tasks.
        if (query.trim() && tasks.length === 0 && !matchesText(epic, query)) return [];
        const id = `epic-${epic.id}`;
        return [
          <EpicGroup
            key={id}
            theme={theme}
            epic={epic}
            open={isOpen(id, isUnfinished(epic))}
            onToggle={() => toggle(id)}
            row={rowProps}
            tasks={tasks}
          />,
        ];
      }),
      <View key="no-epic" style={{ gap: 6, marginTop: 6 }}>
        <SectionHeader theme={theme} label="No epic" count={loose.length} open={looseOpen} onPress={() => toggle("no-epic")} />
        {looseOpen ? loose.map((task) => <TaskRow key={task.id} {...rowProps(task)} />) : null}
      </View>,
    ];
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: pad, paddingBottom: pad * 2 }}>
        <View style={{ width: "100%", maxWidth: MAX_WIDTH, alignSelf: "center", gap: 10 }}>
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={view === "notes" ? "Search notes" : view === "archived" ? "Search the archive" : "Search tasks"}
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              style={[inputStyle(theme), { flex: 1 }]}
            />
            <Button
              theme={theme}
              kind="primary"
              icon="Plus"
              label={layout.compact ? "New" : view === "notes" ? "New note" : "New task"}
              onPress={() => setEditing(view === "notes" ? { ...newTask, note: true } : newTask)}
            />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Chip theme={theme} icon="ListTodo" label="Tasks" selected={view === "tasks"} onPress={() => setView("tasks")} />
            <Chip
              theme={theme}
              icon="StickyNote"
              label={openNotes > 0 ? `Notes ${openNotes}` : "Notes"}
              selected={view === "notes"}
              onPress={() => setView("notes")}
            />
            <Chip theme={theme} icon="Archive" label="Archived" selected={view === "archived"} onPress={() => setView("archived")} />
            <View style={{ flex: 1 }} />
            {view === "tasks" ? (
              <Chip
                theme={theme}
                icon="Layers"
                label="By epic"
                selected={grouping === "epic"}
                onPress={() => setGrouping(grouping === "epic" ? "status" : "epic")}
              />
            ) : null}
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
            <Chip theme={theme} label="All projects" selected={project === null} onPress={() => setProject(null)} />
            <Chip theme={theme} icon="Globe" label="Global" selected={project === GLOBAL} onPress={() => setProject(GLOBAL)} />
            {projectChips.map((p) => (
              <Chip key={p.id} theme={theme} label={p.name} selected={project === p.id} onPress={() => setProject(p.id)} />
            ))}
          </ScrollView>
          {project !== null ? (
            <BoardKey
              key={project}
              theme={theme}
              projectId={project === GLOBAL ? null : project}
              board={board.boards[boardIdOf(project === GLOBAL ? null : project)]}
            />
          ) : null}
          {board.status === "error" ? <Text style={{ color: colors.statusDanger }}>{board.error}</Text> : null}
          {board.status === "loading" ? <Text style={{ color: colors.foregroundMuted }}>Loading tasks…</Text> : null}

          {view === "archived" ? (
            <ArchivedList theme={theme} archived={archived} row={rowProps} />
          ) : view === "notes" ? (
            statusSections(NOTE_SECTIONS)
          ) : grouping === "epic" ? (
            epicGroups()
          ) : (
            statusSections(TASK_SECTIONS)
          )}
        </View>
      </ScrollView>

      <Modal
        title={editingTask ? `${KIND_LABEL[editingTask.kind]} ${editingTask.key}` : newNote ? "New note" : "New task"}
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <Modal.Content>
          {editingTask ? (
            <TaskPanel
              key={`task-${editingTask.id}`}
              theme={theme}
              projects={board.projects}
              task={editingTask}
              onClosed={() => setEditing(null)}
            />
          ) : editing ? (
            <TaskEditor
              key={newNote ? "draft-note" : "draft"}
              theme={theme}
              projects={board.projects}
              target={editing as NewTask}
              onDone={() => setEditing(null)}
              onCancel={() => setEditing(null)}
            />
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}

/** Archived items of every kind, newest archived first, a page at a time. */
function ArchivedList(props: {
  theme: Theme;
  archived: ArchivedItems;
  row(task: Task): { theme: Theme; task: Task; project: string | null; onOpen(): void };
}) {
  const { theme, archived, row } = props;
  const { colors } = theme;
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  return (
    <View style={{ gap: 6, marginTop: 6 }}>
      <Text style={muted}>
        Done, cancelled, processed and discarded items leave the board after the days set in Settings → Plugins → Taskbook. Setting a status
        that is not final brings one back.
      </Text>
      {archived.error ? <Text style={{ fontSize: 12, color: colors.statusDanger }}>{archived.error}</Text> : null}
      {!archived.error && archived.items.length === 0 ? (
        <Text style={muted}>{archived.loading ? "Loading the archive…" : "Nothing archived here"}</Text>
      ) : null}
      {archived.items.map((task) => (
        <TaskRow key={task.id} {...row(task)} />
      ))}
      {archived.items.length > 0 ? (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <Text style={muted}>{`${archived.items.length} of ${archived.total}`}</Text>
          {archived.items.length < archived.total ? (
            <Button theme={theme} label="Load more" disabled={archived.loading} onPress={archived.more} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** An epic with a chevron that shows or hides its tasks, indented below it. */
function EpicGroup(props: {
  theme: Theme;
  epic: Task;
  tasks: readonly Task[];
  open: boolean;
  onToggle(): void;
  row(task: Task): { theme: Theme; task: Task; project: string | null; onOpen(): void };
}) {
  const { theme, epic, tasks, open, onToggle, row } = props;
  const { colors } = theme;
  return (
    <View style={{ gap: 6, marginTop: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${open ? "Hide" : "Show"} the tasks of ${epic.key}`}
          accessibilityState={{ expanded: open }}
          onPress={onToggle}
          style={{ width: CHEVRON, paddingVertical: 10 }}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <TaskRow {...row(epic)} />
        </View>
      </View>
      {open && tasks.length === 0 ? (
        <Text style={{ marginLeft: CHEVRON, fontSize: 12, color: colors.foregroundMuted }}>No tasks</Text>
      ) : null}
      {open
        ? tasks.map((task) => (
            <View key={task.id} style={{ marginLeft: CHEVRON }}>
              <TaskRow {...row(task)} />
            </View>
          ))
        : null}
    </View>
  );
}

/** The filtered board's key, such as HL in HL-12, with a rename field. */
function BoardKey({ theme, projectId, board }: { theme: Theme; projectId: string | null; board: Board | undefined }) {
  const { colors } = theme;
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(board?.key ?? "");
  const save = () =>
    setBoardKey(projectId, text)
      .then((saved) => {
        toast.show(`Key is now ${saved.key}`, { variant: "success" });
        setEditing(false);
      })
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  if (editing) {
    return (
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Key</Text>
        <TextInput
          autoFocus
          value={text}
          onChangeText={(value) => setText(value.toUpperCase())}
          onSubmitEditing={save}
          autoCapitalize="characters"
          maxLength={10}
          style={[inputStyle(theme), { width: 110, paddingVertical: 5 }]}
        />
        <Button theme={theme} kind="primary" icon="Check" label="Save" disabled={!text.trim()} onPress={save} />
        <Button theme={theme} label="Cancel" onPress={() => setEditing(false)} />
      </View>
    );
  }
  const former = board && board.formerKeys.length > 0 ? ` · formerly ${board.formerKeys.join(", ")}` : "";
  const next = board
    ? `Key ${board.key} · next ${formatKey(board.key, "task", board.next)}, note ${formatKey(board.key, "note", board.nextNote)}${former}`
    : "The key is set with the first item";
  return (
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted, flexShrink: 1 }}>{next}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          setText(board?.key ?? "");
          setEditing(true);
        }}
      >
        <Text style={{ fontSize: 12, color: colors.accent }}>{board ? "Rename" : "Set key"}</Text>
      </Pressable>
    </View>
  );
}

function SectionHeader(props: { theme: Theme; label: string; color?: string; count: number; open: boolean; onPress(): void }) {
  const { theme, label, color, count, open, onPress } = props;
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}
    >
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
      {color ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} /> : null}
      <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>{label}</Text>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{count}</Text>
    </Pressable>
  );
}
