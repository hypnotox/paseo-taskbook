import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ScrollView as NativeScroll, Pressable, Text, View } from "react-native";
import { type TaskProjectId, taskProjectIdSchema } from "../shared/projects";
import { isUnfinished, type Task } from "../shared/tasks";
import { type ArchivedItems, useArchived } from "./archived";
import { boardFilter, projectHierarchy, useBetterProjects } from "./better-projects";
import { boardGroups, selectableItems } from "./board-list";
import { BoardToolbar, type BoardView } from "./board-toolbar";
import { BulkToolbar, useBulkSelection } from "./bulk-actions";
import { openItemFate } from "./item-archive";
import { NewItemEditor } from "./new-item";
import { existingProject } from "./projects";
import { ProjectsView } from "./projects-view";
import { getTask, useBoard } from "./store";
import { TaskRow } from "./task-row";
import { TaskPanel } from "./task-view";
import { Button, statusColor, type Theme } from "./ui";

export const BOARD_SCREEN = "board";

/**
 * Screen params: `project` is a task project's id, or absent for every project, and one that names
 * no project counts as absent; `view` is `tasks` or `notes`; a new `compose` value opens a new
 * note, for the Command Center's New note. The `archived` view lists archived items of every kind,
 * loaded from the daemon on demand; the `projects` view lists the projects themselves.
 */

/** A new item to compose: in the filtered project, or in one the user picks first when there is no filter. */
interface NewItem {
  projectId: TaskProjectId | null;
  note: boolean;
}

/** A screen param as a project id; null when the param is absent. */
const projectParam = (param: string | undefined): TaskProjectId | null => (param ? taskProjectIdSchema.parse(param) : null);
const CHEVRON = 36;
const MAX_WIDTH = 980;
const SPLIT_WIDTH = 940;

export function BoardScreen({ theme, host, layout, params }: PluginScreenProps) {
  const board = useBoard();
  const tree = useBetterProjects(host.id);
  const hierarchy = useMemo(() => projectHierarchy(tree, board.projects), [tree, board.projects]);
  const [includeFor, setIncludeFor] = useState<TaskProjectId | null>(null);
  // The project asked for, by param or picker. The filter is `filtered`: an id that names no project filters nothing.
  const [wanted, setWanted] = useState<TaskProjectId | null>(projectParam(params.project));
  const [view, setView] = useState<BoardView>(params.view === "notes" ? "notes" : "tasks");
  const [byEpic, setByEpic] = useState(false);
  const [queries, setQueries] = useState<Record<BoardView, string>>({ tasks: "", notes: "", projects: "", archived: "" });
  const query = queries[view];
  const [width, setWidth] = useState(0);
  const [focused, setFocused] = useState(false);
  const list = useRef<NativeScroll>(null);
  const detail = useRef<NativeScroll>(null);
  const focusPanel = useCallback((active: boolean) => {
    setFocused(active);
    detail.current?.scrollTo({ y: 0, animated: false });
  }, []);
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
  const { choices, ids, additionalCount } = useMemo(
    () => boardFilter(board.projects, hierarchy, project, combined),
    [board.projects, hierarchy, project, combined],
  );
  const inProject = useMemo(() => (ids ? board.tasks.filter((t) => ids.has(t.projectId)) : board.tasks), [board.tasks, ids]);
  const openNotes = inProject.filter((t) => t.kind === "note" && isUnfinished(t)).length;
  const groups = useMemo(
    () =>
      view === "archived" || view === "projects"
        ? []
        : boardGroups(inProject, view === "notes" ? "notes" : byEpic ? "epic" : "status", query, toggled),
    [inProject, view, byEpic, query, toggled],
  );
  const toggle = (id: string) => {
    const next = new Set(toggled);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setToggled(next);
  };
  const eligible = useMemo(() => selectableItems(groups, query), [groups, query]);
  const bulk = useBulkSelection(eligible);
  // Screen navigation can change the scope even while the normal toolbar is hidden.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new screen request or filter change ends selection.
  useEffect(() => bulk.close(), [params.compose, view, project]);
  const top = () => list.current?.scrollTo({ y: 0, animated: false });
  const switchView = (next: BoardView) => {
    setView(next);
    setEditing(null);
    setCreatingProject(false);
    top();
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
  const split = !!editingTask && !layout.compact && width >= SPLIT_WIDTH && !focused;
  const compact = layout.compact || width < 620 || (split && width < 1170);
  const pad = compact ? 12 : 20;
  const searching = !!query.trim();
  const closeItem = () => {
    setEditing((current) => (current && "id" in current && current.id === editingTask?.id ? null : current));
  };
  const rowProps = (task: Task) => ({
    theme,
    task,
    active: editingTask?.id === task.id,
    selection: bulk.active?.row(task),
    project: !ids || (view !== "archived" && ids.size > 1) ? task.projectName : null,
    onOpen: () => setEditing(task),
  });
  const create = () => (view === "projects" ? setCreatingProject(true) : setEditing({ projectId: project, note: view === "notes" }));

  return (
    <View
      style={{ flex: 1, flexDirection: "row", backgroundColor: colors.surface0 }}
      onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
    >
      {/* Keep the list and the same panel mounted across width and editor changes. */}
      <View
        style={{
          flex: 1,
          display: editingTask && !split ? "none" : "flex",
          maxWidth: MAX_WIDTH,
          marginHorizontal: "auto",
          paddingHorizontal: pad,
          paddingTop: compact ? 4 : 12,
        }}
      >
        {bulk.active ? (
          <BulkToolbar theme={theme} selection={bulk.active} />
        ) : (
          <BoardToolbar
            theme={theme}
            onStartSelection={
              groups.length && board.status === "ready"
                ? () => {
                    setEditing(null);
                    bulk.start();
                  }
                : undefined
            }
            view={view}
            onView={switchView}
            onNew={create}
            compact={compact}
            narrow={width < 380}
            query={query}
            onQuery={(value) => {
              setQueries({ ...queries, [view]: value });
              top();
            }}
            notes={openNotes}
            projects={choices}
            selected={filtered}
            onSelect={(id) => {
              selectProject(id);
              setEditing(null);
              top();
            }}
            byEpic={byEpic}
            toggleGrouping={() => {
              setByEpic(!byEpic);
              top();
            }}
            combined={combined}
            additionalCount={additionalCount}
            toggleCombined={() => {
              setIncludeFor(combined ? null : project);
              top();
            }}
          />
        )}
        {board.status === "error" ? <Text style={{ color: colors.statusDanger }}>{board.error}</Text> : null}
        {board.status === "loading" ? <Text style={{ color: colors.foregroundMuted }}>Loading tasks…</Text> : null}
        <ScrollView ref={list} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: pad * 2, gap: 12 }}>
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
                  setQueries({ ...queries, tasks: "" });
                  switchView("tasks");
                }}
              />
            )
          ) : view === "archived" ? (
            <ArchivedList theme={theme} archived={archived} row={rowProps} />
          ) : groups.length ? (
            groups.map((group) => {
              const onToggle = searching ? undefined : () => toggle(group.id);
              return group.epic ? (
                <EpicGroup
                  key={group.id}
                  theme={theme}
                  epic={group.epic}
                  open={group.open}
                  onToggle={onToggle}
                  row={rowProps}
                  tasks={group.tasks}
                />
              ) : (
                <View key={group.id}>
                  <SectionHeader
                    theme={theme}
                    label={group.label}
                    color={group.status ? statusColor(theme, group.status) : undefined}
                    count={group.tasks.length}
                    open={group.open}
                    onPress={onToggle}
                  />
                  {group.open ? group.tasks.map((task) => <TaskRow key={task.id} {...rowProps(task)} />) : null}
                </View>
              );
            })
          ) : board.status === "ready" ? (
            <View style={{ paddingVertical: 48, gap: 14, alignItems: "center" }}>
              <Icon name={searching ? "Search" : choices.length ? "ListTodo" : "FolderPlus"} color={colors.foregroundMuted} size={26} />
              <Text style={{ fontWeight: "600", fontSize: 17, color: colors.foreground, textAlign: "center" }}>
                {searching ? "No matches" : choices.length ? `No ${view} here yet` : "Create a board to get started"}
              </Text>
              {bulk.active ? null : searching ? (
                <Button theme={theme} label="Clear search" onPress={() => setQueries({ ...queries, [view]: "" })} />
              ) : choices.length ? (
                <Button theme={theme} label={view === "notes" ? "New note" : "New task"} onPress={create} />
              ) : (
                <Button
                  theme={theme}
                  kind="primary"
                  label="New board"
                  onPress={() => {
                    switchView("projects");
                    setCreatingProject(true);
                  }}
                />
              )}
            </View>
          ) : null}
        </ScrollView>
      </View>
      {editingTask ? (
        <ScrollView
          ref={detail}
          key={editingTask.id}
          keyboardShouldPersistTaps="handled"
          style={{
            flex: 1,
            maxWidth: split ? "45%" : "100%",
            backgroundColor: colors.surface1,
            borderLeftWidth: split ? 1 : 0,
            borderColor: colors.border,
          }}
          contentContainerStyle={{ padding: pad, paddingBottom: pad * 2 }}
        >
          <View style={{ maxWidth: 760, width: "100%", alignSelf: "center" }}>
            <TaskPanel
              theme={theme}
              projects={board.projects}
              task={editingTask}
              onFocusChange={focusPanel}
              onBack={closeItem}
              onClosed={closeItem}
            />
          </View>
        </ScrollView>
      ) : null}
      <Modal
        title={newItem?.note ? "New note" : "New task"}
        open={!!newItem}
        onOpenChange={(open) => {
          if (!open) setEditing((current) => (current === newItem ? null : current));
        }}
      >
        <Modal.Content>
          {newItem && board.status === "ready" ? (
            <NewItemEditor
              key={newItem.note ? "draft-note" : "draft"}
              theme={theme}
              projects={board.projects}
              projectId={newItem.projectId}
              note={newItem.note}
              onDone={() => setEditing((current) => (current === newItem ? null : current))}
              onCancel={() => setEditing(null)}
            />
          ) : board.status === "error" ? (
            <Text style={{ color: colors.statusDanger }}>{board.error}</Text>
          ) : (
            <Text style={{ color: colors.foregroundMuted }}>Loading boards…</Text>
          )}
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
    <View style={{ marginTop: 6 }}>
      <Text style={muted}>Restore an item to edit it. Change automatic archiving in Settings → Plugins → Taskbook.</Text>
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
  onToggle: (() => void) | undefined;
  row(task: Task): { theme: Theme; task: Task; project: string | null; onOpen(): void };
}) {
  const { theme, epic, tasks, open, onToggle, row } = props;
  const { colors } = theme;
  return (
    <View style={{ marginTop: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        {onToggle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${open ? "Hide" : "Show"} the tasks of ${epic.key}`}
            accessibilityState={{ expanded: open }}
            onPress={onToggle}
            style={{ width: CHEVRON, minHeight: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }}>
          <TaskRow {...row(epic)} />
        </View>
      </View>
      {open && onToggle && tasks.length === 0 ? (
        <Text style={{ marginLeft: CHEVRON, fontSize: 12, color: colors.foregroundMuted }}>No tasks in this view</Text>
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

function SectionHeader(props: {
  theme: Theme;
  label: string;
  color: string | undefined;
  count: number;
  open: boolean;
  onPress: (() => void) | undefined;
}) {
  const { theme, label, color, count, open, onPress } = props;
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : "header"}
      disabled={!onPress}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
    >
      {onPress ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} /> : null}
      {color ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} /> : null}
      <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>{label}</Text>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{count}</Text>
    </Pressable>
  );
}
