import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type TaskProjectId, taskProjectIdSchema } from "../shared/projects";
import { type ItemStatus, isUnfinished, KIND_LABEL, matchesText, STATUS_LABEL, type Task } from "../shared/tasks";
import { type ArchivedItems, useArchived } from "./archived";
import { boardFilter, projectHierarchy, useBetterProjects } from "./better-projects";
import { openItemFate } from "./item-archive";
import { NewItemEditor } from "./new-item";
import { existingProject } from "./projects";
import { ProjectsView } from "./projects-view";
import { getTask, useBoard } from "./store";
import { TaskRow } from "./task-row";
import { TaskPanel } from "./task-view";
import { Button, Chip, inputStyle, statusColor, type Theme } from "./ui";

export const BOARD_SCREEN = "board";

/**
 * Screen params: `project` is a task project's id, or absent for every project, and one that names
 * no project counts as absent; `view` is `tasks` or `notes`; a new `compose` value opens a new
 * note, for the Command Center's New note. The `archived` view lists archived items of every kind,
 * loaded from the daemon on demand; the `projects` view lists the projects themselves.
 */
type BoardView = "tasks" | "notes" | "archived" | "projects";
/** A new item to compose: in the filtered project, or in one the user picks first when there is no filter. */
interface NewItem {
  projectId: TaskProjectId | null;
  note: boolean;
}

/** A screen param as a project id; null when the param is absent. */
const projectParam = (param: string | undefined): TaskProjectId | null => (param ? taskProjectIdSchema.parse(param) : null);
type Grouping = "status" | "epic";

/** Task sections top to bottom: what waits for the user, then current work. */
const TASK_SECTIONS: readonly ItemStatus[] = ["review", "in_progress", "todo", "backlog", "done", "cancelled"];
const NOTE_SECTIONS: readonly ItemStatus[] = ["open", "processed", "discarded"];
/** Sections that start collapsed: finished work and notes dealt with. */
const CLOSED_AT_START: readonly ItemStatus[] = ["done", "cancelled", "processed", "discarded"];
const SEARCH_PLACEHOLDER: Readonly<Record<BoardView, string>> = {
  tasks: "Search tasks",
  notes: "Search notes",
  archived: "Search the archive",
  projects: "Search projects",
};
/** Keeps rows readable on wide windows. */
const MAX_WIDTH = 860;
/** The collapse chevron beside an epic; its tasks are indented by as much. */
const CHEVRON = 22;

const byStatusOrder = (a: Task, b: Task) => TASK_SECTIONS.indexOf(a.status) - TASK_SECTIONS.indexOf(b.status);

export function BoardScreen({ theme, host, layout, params }: PluginScreenProps) {
  const board = useBoard();
  const tree = useBetterProjects(host.id);
  const hierarchy = useMemo(() => projectHierarchy(tree, board.projects), [tree, board.projects]);
  const [includeFor, setIncludeFor] = useState<TaskProjectId | null>(null);
  // The project asked for, by param or chip. The filter is `filtered`: an id that names no project filters nothing.
  const [wanted, setWanted] = useState<TaskProjectId | null>(projectParam(params.project));
  const [view, setView] = useState<BoardView>(params.view === "notes" ? "notes" : "tasks");
  const [grouping, setGrouping] = useState<Grouping>("status");
  const [query, setQuery] = useState("");
  // Sections the user opened or closed, against their default.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<Task | NewItem | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const toast = useToast();
  const { colors } = theme;

  const selectProject = useCallback((id: TaskProjectId | null) => {
    setWanted(id);
    setIncludeFor(null);
  }, []);
  useEffect(() => selectProject(projectParam(params.project)), [params.project, selectProject]);
  useEffect(() => {
    if (params.view === "notes" || params.view === "tasks") setView(params.view);
  }, [params.view]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new compose request opens the new note; a later project change must not.
  useEffect(() => {
    if (!params.compose) return;
    setView("notes");
    setEditing({ projectId: projectParam(params.project), note: true });
  }, [params.compose]);

  const filtered = existingProject(board.projects, wanted);
  const project = filtered?.id ?? null;
  const archived = useArchived(view === "archived", query, project, board.tasks);

  const combined = project !== null && includeFor === project;
  const { choices, ids, descendantCount } = useMemo(
    () => boardFilter(board.projects, hierarchy, new Set(board.tasks.map((t) => t.projectId)), project, combined),
    [board.tasks, board.projects, hierarchy, project, combined],
  );
  // Archive pages use their own single-project filter. The Notes badge always reflects the active board.
  const projectChips = view === "archived" ? board.projects.filter((p) => p.id === project || archived.projectIds.includes(p.id)) : choices;
  const inProject = useMemo(() => (ids ? board.tasks.filter((t) => ids.has(t.projectId)) : board.tasks), [board.tasks, ids]);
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

  // An archived item is not on the board: it comes from the loaded archive, or as it was last read.
  const openItem = editing && "id" in editing ? editing : null;
  const onBoard = openItem ? board.tasks.find((t) => t.id === openItem.id) : undefined;
  const editingTask = openItem ? (onBoard ?? archived.items.find((t) => t.id === openItem.id) ?? openItem) : null;
  const fate = openItem ? openItemFate(openItem, onBoard !== undefined, board.status === "ready") : "same";
  // A restored item is on the board again: the panel takes that copy, so that its next archive is noticed.
  useEffect(() => {
    if (fate === "returned" && onBoard) setEditing(onBoard);
  }, [fate, onBoard]);
  // An item that left the board while open was archived or deleted, here or elsewhere, or its
  // project was archived, which reads as deleted here: ask the daemon which.
  // Until it answers, the panel stays on the item as it was opened.
  const left = fate === "left" ? openItem : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asks once per item that left the board, not on every render.
  useEffect(() => {
    if (!left) return;
    let live = true;
    getTask(left.id)
      .then((now) => {
        if (!live) return;
        if (now) return setEditing(now);
        toast.show(`${left.key} was deleted, or its project archived`);
        setEditing(null);
      })
      .catch((err: unknown) => console.warn(`[taskbook] reading ${left.key} failed: ${errorMessage(err)}`));
    return () => {
      live = false;
    };
  }, [left?.id]);
  const newItem = editing && !("id" in editing) ? editing : null;
  const pad = layout.compact ? 12 : 20;
  const rowProps = (task: Task) => ({
    theme,
    task,
    project: !ids || (view !== "archived" && ids.size > 1) ? task.projectName : null,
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
              placeholder={SEARCH_PLACEHOLDER[view]}
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              style={[inputStyle(theme), { flex: 1 }]}
            />
            <Button
              theme={theme}
              kind="primary"
              icon="Plus"
              label={layout.compact ? "New" : view === "projects" ? "New project" : view === "notes" ? "New note" : "New task"}
              onPress={() => (view === "projects" ? setCreatingProject(true) : setEditing({ projectId: project, note: view === "notes" }))}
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
            <Chip theme={theme} icon="Folder" label="Projects" selected={view === "projects"} onPress={() => setView("projects")} />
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
          {view === "projects" ? null : (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
              <Chip theme={theme} label="All projects" selected={project === null} onPress={() => selectProject(null)} />
              {projectChips.map((p) => (
                <Chip key={p.id} theme={theme} label={p.name} selected={project === p.id} onPress={() => selectProject(p.id)} />
              ))}
            </ScrollView>
          )}
          {(view === "tasks" || view === "notes") && descendantCount > 0 ? (
            <View style={{ flexDirection: "row" }}>
              <Chip
                theme={theme}
                icon="Network"
                label={`Include descendants (${descendantCount})`}
                selected={combined}
                onPress={() => setIncludeFor(combined ? null : project)}
              />
            </View>
          ) : null}
          {board.status === "error" ? <Text style={{ color: colors.statusDanger }}>{board.error}</Text> : null}
          {board.status === "loading" ? <Text style={{ color: colors.foregroundMuted }}>Loading tasks…</Text> : null}

          {view === "projects" ? (
            board.status === "loading" ? null : (
              <ProjectsView
                theme={theme}
                tree={tree}
                hierarchy={hierarchy}
                creating={creatingProject}
                onCreatingChange={setCreatingProject}
                projects={board.projects}
                tasks={board.tasks}
                archivedProjects={board.archivedProjects}
                query={query}
                onOpenBoard={(opened) => {
                  selectProject(opened.id);
                  setQuery("");
                  setView("tasks");
                }}
              />
            )
          ) : view === "archived" ? (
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
        title={editingTask ? `${KIND_LABEL[editingTask.kind]} ${editingTask.key}` : newItem?.note ? "New note" : "New task"}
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
          ) : newItem && board.status === "ready" ? (
            <NewItemEditor
              key={newItem.note ? "draft-note" : "draft"}
              theme={theme}
              projects={board.projects}
              projectId={newItem.projectId}
              note={newItem.note}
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
        Done, cancelled, processed and discarded items leave the board after the days set in Settings → Plugins → Taskbook, and Archive in
        an item's view takes any item off it. Archived items are read-only until Restore in their view puts them back.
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
