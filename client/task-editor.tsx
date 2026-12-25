import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { activeProjects, type Project, type TaskProjectId } from "../shared/projects";
import {
  type Actor,
  type Assignee,
  actorLabel,
  type Draft,
  describeEvent,
  type ItemStatus,
  isUnfinished,
  type Kind,
  keyLookup,
  parseKey,
  resolveKey,
  STATUS_LABEL,
  sourcesOf,
  statusesOf,
  type Task,
  type TaskEvent,
} from "../shared/tasks";
import { assignBlock, assigneeOf, type DialogSession, effectiveAccessIn } from "./access";
import { AttachmentsSection } from "./attachments";
import { DraftSaves, type DraftSink, DraftWriter, draftScopeOf, formOf, isTask, type NewTask, restoreFrom } from "./drafts";
import { ProjectChoices } from "./project-forms";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import {
  assignTask,
  clearDraft,
  createTask,
  deleteTask,
  loadDraft,
  putDraft,
  relatedTasks,
  resolveTask,
  taskHistory,
  updateTask,
  useBoard,
} from "./store";
import { useAssigneeTitle } from "./task-row";
import { Button, Chip, inputStyle, Label, StatusChip, type Theme } from "./ui";

const saves = new DraftSaves();

interface EditorProps {
  theme: Theme;
  projects: readonly Project[];
  /** An existing item to edit, or the start of a new one. */
  target: Task | NewTask;
  /** Only the board's explicit New action should open the keyboard on mount. */
  autoFocus?: boolean;
  onDone(task: Task | null): void;
  onCancel?(): void;
  /** Shown for an existing item; puts a reference to it into the agent's prompt. */
  onInsert?: ((task: Task) => void) | undefined;
  /** Shown above the title field; "Title" when absent, for dialogs whose title names the item. */
  heading?: string | undefined;
  /** The session the editor was opened from; offers to assign the item to it. */
  session?: DialogSession | undefined;
}

/** The description box grows from about 4 to about 15 lines. */
const DESCRIPTION_MIN = 90;
const DESCRIPTION_MAX = 330;
const LINE_HEIGHT = 20;
/** Average width of a 14 px character, for estimating where lines wrap. */
const CHAR_WIDTH = 7.4;

/**
 * The description box's height, from the text and the box's width. Computed rather than measured:
 * sizing the box from its own reported content size loops on the web ("Maximum update depth").
 */
function descriptionHeight(text: string, width: number): number {
  const perLine = Math.max(20, Math.floor((width - 22) / CHAR_WIDTH));
  const lines = text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / perLine)), 0);
  return Math.min(DESCRIPTION_MAX, Math.max(DESCRIPTION_MIN, lines * LINE_HEIGHT + 22));
}

/**
 * The fields of one task; saving creates or updates it. Remount with a new `key` per task.
 * Unsaved text is kept as a draft on the daemon; the form opens once the draft is read. Not for an
 * archived item, which is read-only: `TaskPanel` shows its view instead.
 */
export function TaskEditor(props: EditorProps) {
  const scope = draftScopeOf(props.target);
  const scopeId = JSON.stringify(scope);
  const [loaded, setLoaded] = useState<{ scopeId: string; draft: Draft | null } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the scope's id: the scope itself is a new object every render.
  useEffect(() => {
    let live = true;
    void saves
      .beforeLoad(scope)
      .then(() => loadDraft(scope))
      .then((draft) => {
        if (live) setLoaded({ scopeId, draft });
      });
    return () => {
      live = false;
    };
  }, [scopeId]);
  if (loaded?.scopeId !== scopeId) return <Text style={{ color: props.theme.colors.foregroundMuted }}>Loading draft…</Text>;
  return <TaskForm key={scopeId} {...props} draft={loaded.draft} />;
}

/**
 * The board's items plus the archived ones related to `item` (its epic, tasks, links, and those its
 * history names), which the pushed board leaves out. Reloaded whenever the item changes.
 */
export function useItemsAround(item: Task | null): readonly Task[] {
  const { tasks } = useBoard();
  const [related, setRelated] = useState<readonly Task[]>([]);
  const version = item ? JSON.stringify(item) : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the item's id and serialised content; the object changes identity on each board push.
  useEffect(() => {
    if (!item) return;
    let live = true;
    relatedTasks(item.id)
      .then((list) => {
        if (live) setRelated(list);
      })
      .catch((err: unknown) => console.warn(`[taskbook] reading related items failed: ${errorMessage(err)}`));
    return () => {
      live = false;
    };
  }, [item?.id, version]);
  return useMemo(() => {
    const onBoard = new Set(tasks.map((task) => task.id));
    return [...tasks, ...related.filter((task) => !onBoard.has(task.id))];
  }, [tasks, related]);
}

const schedule = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

function TaskForm({
  theme,
  projects,
  target,
  autoFocus,
  onDone,
  onCancel,
  onInsert,
  heading,
  session,
  draft,
}: EditorProps & { draft: Draft | null }) {
  const existing = isTask(target) ? target : null;
  const toast = useToast();
  const items = useItemsAround(existing);
  // Read once: the form starts from the stored item, or from a draft that differs from it.
  const [restored] = useState(() => restoreFrom(draft, target));
  const [expanded, setExpanded] = useState(!!restored);
  const [initial] = useState(() => restored?.fields ?? formOf(target));
  const [kind, setKind] = useState<Kind>(initial.kind);
  const [title, setTitle] = useState(initial.title);
  const [description, setDescription] = useState(initial.description);
  const [status, setStatus] = useState<ItemStatus>(initial.status);
  const [projectId, setProjectId] = useState<TaskProjectId>(initial.projectId);
  const [parentId, setParentId] = useState<number | null>(initial.parentId);
  // Editing the form or changing the item's assignment invalidates a pending move confirmation.
  const confirmation = useReleaseConfirmation(
    JSON.stringify({
      kind,
      title,
      description,
      status,
      projectId,
      parentId,
      storedProjectId: existing?.projectId ?? null,
      storedAssignee: existing?.assignee?.agentId ?? null,
    }),
  );
  const saving = confirmation.busy;
  const [descriptionWidth, setDescriptionWidth] = useState(400);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState(restored ? { taskChanged: restored.taskChanged } : null);
  // A slow save must not close or reset a different editor opened in the meantime.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [writer] = useState(() => {
    const scope = draftScopeOf(target);
    const sink: DraftSink = {
      put: (fields, baseUpdatedAt) => putDraft(scope, fields, baseUpdatedAt),
      clear: () => clearDraft(scope),
    };
    const baseUpdatedAt = restored ? restored.baseUpdatedAt : (existing?.updatedAt ?? null);
    return new DraftWriter(sink, schedule, { base: formOf(target), baseUpdatedAt, current: initial });
  });

  useEffect(() => {
    // A draft equal to the stored item is left over: drop it.
    if (draft && !restored) writer.discard();
    // Closing the editor keeps the draft, including the last keystrokes.
    return () => writer.flush();
  }, [writer, draft, restored]);
  useEffect(() => {
    writer.edit({ kind, title, description, status, projectId, parentId });
  }, [writer, kind, title, description, status, projectId, parentId]);

  /** Shows `stored` as it is now, dropping unsaved edits and the draft: on Discard. */
  const showStored = (stored: Task | NewTask) => {
    const fields = formOf(stored);
    setKind(fields.kind);
    setTitle(fields.title);
    setDescription(fields.description);
    setStatus(fields.status);
    setProjectId(fields.projectId);
    setParentId(fields.parentId);
    setNotice(null);
    setExpanded(false);
    writer.rebase(fields, isTask(stored) ? stored.updatedAt : null);
  };

  // Only a task has an epic, and only one in its own project.
  const changeKind = (next: Kind) => {
    setKind(next);
    if (next !== "task") setParentId(null);
  };
  const changeProject = (next: TaskProjectId) => {
    setProjectId(next);
    const epic = items.find((item) => item.id === parentId);
    if (epic && epic.projectId !== next) setParentId(null);
  };

  const save = () => {
    if (!title.trim() || saving) return;
    const fields = { kind, title, description, status, projectId, parentId: kind === "task" ? parentId : null };
    // The store's refusal, worded as a failed save.
    const saved = <T,>(write: () => Promise<T>) =>
      saves
        .run(draftScopeOf(target), async () => {
          const result = await write();
          await writer.finish();
          return result;
        })
        .catch((err: unknown) => {
          throw new Error(`Saving failed: ${errorMessage(err)}`);
        });
    if (!existing) {
      void confirmation.write(async () => {
        const task = await saved(() => createTask(fields));
        toast.show(`Added ${task.key}`, { variant: "success" });
        if (mounted.current) onDone(task);
      });
      return;
    }
    const commit = async () => {
      const outcome = await saved(() => updateTask(existing.id, fields));
      confirmation.report(`Saved ${outcome.task.key}`, outcome);
      if (mounted.current) onDone(outcome.task);
    };
    // Moving a held item can take it out of its holder's access, which releases it: ask first.
    const moves = existing.assignee !== null && projectId !== existing.projectId;
    void (moves ? confirmation.request({ kind: "update", id: existing.id, patch: fields }, "move", commit) : confirmation.write(commit));
  };

  const remove = () => {
    if (!existing) return;
    if (!confirmDelete) return setConfirmDelete(true);
    deleteTask(existing.id)
      .then(() => {
        void writer.finish();
        toast.show(`Deleted ${existing.key}`);
        if (mounted.current) onDone(null);
      })
      .catch((err: unknown) => toast.error(`Deleting failed: ${errorMessage(err)}`));
  };

  const sources = existing ? sourcesOf(existing, items) : [];
  const destination = projects.find((project) => project.id === projectId);
  const titleField = (
    <TextInput
      autoFocus={autoFocus}
      accessibilityLabel={`${kind} title`}
      value={title}
      editable={!!existing || !saving}
      onChangeText={setTitle}
      placeholder={kind === "note" ? "What's on your mind?" : kind === "epic" ? "Epic title" : "Task title"}
      placeholderTextColor={theme.colors.foregroundMuted}
      onSubmitEditing={save}
      returnKeyType="done"
      style={[inputStyle(theme), existing ? null : { flex: 1, minWidth: 0 }]}
    />
  );
  return (
    <View style={{ gap: 10 }} pointerEvents={!existing && saving ? "none" : "auto"}>
      {notice ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, flexShrink: 1 }}>
            {notice.taskChanged
              ? "Restored unsaved draft. The item changed since; saving replaces those changes."
              : "Restored unsaved draft"}
          </Text>
          <Button theme={theme} icon="RotateCcw" label="Discard" onPress={() => showStored(target)} />
        </View>
      ) : null}
      {!existing ? (
        <>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {titleField}
            <Button theme={theme} kind="primary" icon="Plus" label="Add" onPress={save} disabled={!title.trim() || saving} />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ flex: 1, minWidth: 100, fontSize: 14, color: theme.colors.foregroundMuted }}>
              {`${destination?.name ?? "Unknown project"} · ${kind === "epic" ? "Epic · " : ""}${STATUS_LABEL[status]}`}
            </Text>
            <Button theme={theme} icon={expanded ? "ChevronUp" : "ChevronDown"} label="Details" onPress={() => setExpanded(!expanded)} />
            {onCancel ? <Button theme={theme} label="Cancel" onPress={onCancel} /> : null}
          </View>
        </>
      ) : null}
      {existing || expanded ? (
        <>
          {kind === "note" ? null : (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Chip theme={theme} icon="SquareCheckBig" label="Task" selected={kind === "task"} onPress={() => changeKind("task")} />
              <Chip theme={theme} icon="Layers" label="Epic" selected={kind === "epic"} onPress={() => changeKind("epic")} />
            </View>
          )}
          {existing ? (
            <View>
              <Label theme={theme}>{heading ?? "Title"}</Label>
              {titleField}
            </View>
          ) : null}
          <View>
            <Label theme={theme}>Description</Label>
            <TextInput
              value={description}
              onChangeText={setDescription}
              placeholder="Details, context, ideas (Markdown)"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              // Grows with the text, then scrolls inside. The width does not depend on the height.
              onLayout={(event) => setDescriptionWidth(event.nativeEvent.layout.width)}
              style={[inputStyle(theme, true), { height: descriptionHeight(description, descriptionWidth), lineHeight: LINE_HEIGHT }]}
            />
          </View>
          <AttachmentsSection theme={theme} task={existing ? (items.find((item) => item.id === existing.id) ?? existing) : null} />
          <View>
            <Label theme={theme}>Status</Label>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {statusesOf(kind).map((s) => (
                <StatusChip key={s} theme={theme} status={s} selected={status === s} onPress={() => setStatus(s)} />
              ))}
            </View>
          </View>
          <ProjectPicker theme={theme} projects={projects} value={projectId} onChange={changeProject} />
          {kind === "task" ? (
            <EpicPicker
              theme={theme}
              items={items}
              selfId={existing?.id ?? null}
              projectId={projectId}
              value={parentId}
              onChange={setParentId}
            />
          ) : null}
        </>
      ) : null}
      {existing ? (
        <>
          {existing.kind === "epic" ? <EpicProgress theme={theme} epic={existing} /> : null}
          {existing.kind === "note" ? <ProducedLinks theme={theme} note={existing} items={items} /> : null}
          {sources.length > 0 ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {`From note ${sources.map((note) => note.key).join(", ")}`}
            </Text>
          ) : null}
          <AssigneeLine theme={theme} task={existing} session={session} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <Button theme={theme} kind="primary" icon="Check" label="Save" disabled={!title.trim() || saving} onPress={save} />
            {onCancel ? <Button theme={theme} label="Cancel" onPress={onCancel} /> : null}
            <View style={{ flex: 1 }} />
            {onInsert ? <Button theme={theme} icon="TextCursorInput" label="Insert in prompt" onPress={() => onInsert(existing)} /> : null}
            <Button
              theme={theme}
              kind={confirmDelete ? "danger" : "plain"}
              icon="Trash2"
              label={confirmDelete ? "Really delete?" : "Delete"}
              onPress={remove}
            />
          </View>
        </>
      ) : null}
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
      {existing ? <History theme={theme} task={existing} items={items} session={session} /> : null}
    </View>
  );
}

/** A chip label cut to fit a phone's width. */
const short = (text: string, max = 32) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A task's epic: none, or one of the unfinished epics on the board in the task's project (plus the current one). */
function EpicPicker(props: {
  theme: Theme;
  items: readonly Task[];
  /** The item being edited, which cannot be its own epic (an epic turning into a task). */
  selfId: number | null;
  projectId: TaskProjectId;
  value: number | null;
  onChange(parentId: number | null): void;
}) {
  const { theme, items, selfId, projectId, value, onChange } = props;
  const epics = items
    .filter(
      (item) =>
        item.kind === "epic" &&
        item.id !== selfId &&
        item.projectId === projectId &&
        // `items` also holds archived epics the task's history names, which may be unfinished.
        ((isUnfinished(item) && item.archivedAt === null) || item.id === value),
    )
    .sort((a, b) => a.number - b.number);
  return (
    <View>
      <Label theme={theme}>Epic</Label>
      {epics.length === 0 && value === null ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>No open epics in this project</Text>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Chip theme={theme} label="None" selected={value === null} onPress={() => onChange(null)} />
          {epics.map((epic) => (
            <Chip
              key={epic.id}
              theme={theme}
              icon="Layers"
              label={short(`${epic.key} ${epic.title}`)}
              selected={value === epic.id}
              onPress={() => onChange(epic.id)}
            />
          ))}
        </View>
      )}
    </View>
  );
}

/** An epic's done tasks out of its tasks, without the cancelled ones and those archived unfinished (`Task.progress`). */
export function EpicProgress({ theme, epic }: { theme: Theme; epic: Task }) {
  const { done, total } = epic.progress ?? { done: 0, total: 0 };
  return (
    <View>
      <Label theme={theme}>Progress</Label>
      <Text style={{ fontSize: 13, color: theme.colors.foreground }}>
        {total === 0 ? "No tasks yet" : `${done} of ${total} task${total === 1 ? "" : "s"} done`}
      </Text>
    </View>
  );
}

/** The tasks and epics a note produced, with Unlink, and a key field to link another. Saves at once. */
function ProducedLinks({ theme, note, items }: { theme: Theme; note: Task; items: readonly Task[] }) {
  const { colors } = theme;
  const toast = useToast();
  const { projects } = useBoard();
  const [text, setText] = useState("");
  const [linking, setLinking] = useState(false);
  const linked = note.produced.flatMap((id) => items.filter((item) => item.id === id));
  const failed = (err: unknown) => toast.error(errorMessage(err));
  const save = (produced: number[], done: string) =>
    updateTask(note.id, { produced })
      .then(() => toast.show(done, { variant: "success" }))
      .catch(failed);
  // An archived item is not on this client's board unless it is already related: the daemon knows it.
  const find = async (ref: string) => resolveKey(items, projects, ref) ?? (await resolveTask(ref));
  const add = async () => {
    const ref = text.trim();
    if (!parseKey(ref)) {
      toast.error(`"${ref}" is not a key such as HL-12.`);
      return;
    }
    setLinking(true);
    try {
      const target = await find(ref);
      if (!target) {
        toast.error(`No item ${ref}.`);
        return;
      }
      if (target.kind === "note") {
        toast.error(`${target.key} is a note; a note links to the tasks and epics it produced.`);
        return;
      }
      setText("");
      await save([...note.produced, target.id], `Linked ${target.key}`);
    } catch (err) {
      failed(err);
    } finally {
      setLinking(false);
    }
  };
  return (
    <View>
      <Label theme={theme}>Produced</Label>
      <View style={{ gap: 6 }}>
        {linked.length === 0 ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Nothing linked yet</Text> : null}
        {linked.map((item) => (
          <View key={item.id} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <Text style={{ fontSize: 13, color: colors.foreground, flexShrink: 1 }} numberOfLines={1}>
              {`${item.key} · ${item.title}`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Unlink ${item.key}`}
              onPress={() =>
                void save(
                  note.produced.filter((id) => id !== item.id),
                  `Unlinked ${item.key}`,
                )
              }
            >
              <Icon name="X" size={14} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        ))}
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <TextInput
            value={text}
            onChangeText={setText}
            onSubmitEditing={() => {
              if (!linking) void add();
            }}
            placeholder="Key, such as HL-12"
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="characters"
            style={[inputStyle(theme), { flex: 1, paddingVertical: 5 }]}
          />
          <Button theme={theme} icon="Link" label="Link" disabled={!text.trim() || linking} onPress={() => void add()} />
        </View>
      </View>
    </View>
  );
}

/** History lines shown before "Show all". */
const HISTORY_SHOWN = 8;

/** Local date and time, `2026-12-09 17:55`. */
export function when(at: string): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function who(actor: Actor, session?: DialogSession): string {
  if (actor.kind === "user") return "You";
  if (actor.kind === "agent" && actor.agentId === session?.agentId) return "This session";
  return actorLabel(actor);
}

/** The item's changes, newest first. */
export function History(props: {
  theme: Theme;
  task: Task;
  items: readonly Task[];
  session?: DialogSession | undefined;
  /** Leaves out the "History" label, for a place that has its own heading. */
  unlabelled?: boolean;
}) {
  const { theme, task, items, session } = props;
  const keyOf = keyLookup(items);
  const { colors } = theme;
  const [events, setEvents] = useState<readonly TaskEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Reloads whenever the pushed task differs, so changes made elsewhere show up too.
  const version = JSON.stringify(task);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the serialised task, so a change made elsewhere reloads the history.
  useEffect(() => {
    let live = true;
    taskHistory(task.id)
      .then((list) => {
        if (!live) return;
        setEvents(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (live) setError(`History failed: ${errorMessage(err)}`);
      });
    return () => {
      live = false;
    };
  }, [task.id, version]);

  const shown = events && !showAll ? events.slice(0, HISTORY_SHOWN) : events;
  return (
    <View>
      {props.unlabelled ? null : <Label theme={theme}>History</Label>}
      {error ? <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text> : null}
      {!events && !error ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Loading…</Text> : null}
      <View style={{ gap: 6 }}>
        {(shown ?? []).map((event) => (
          <View key={event.id} style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 4, alignItems: "center" }}>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{`${when(event.at)} · ${who(event.actor, session)}`}</Text>
            <Text style={{ fontSize: 12, color: colors.foreground, flexShrink: 1 }}>{describeEvent(event, keyOf)}</Text>
          </View>
        ))}
      </View>
      {events && !showAll && events.length > HISTORY_SHOWN ? (
        <Pressable accessibilityRole="button" onPress={() => setShowAll(true)} style={{ marginTop: 6 }}>
          <Text style={{ fontSize: 12, color: colors.accent }}>{`Show all ${events.length}`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Who works on the task, with assign and release buttons. Saves at once, apart from the form.
 * `readOnly` leaves the buttons out, for an archived item, which no session can take or let go.
 */
export function AssigneeLine(props: { theme: Theme; task: Task; session?: DialogSession | undefined; readOnly?: boolean }) {
  const { theme, task, session, readOnly } = props;
  const toast = useToast();
  const board = useBoard();
  const title = useAssigneeTitle(task.assignee);
  const mine = !!session && task.assignee?.agentId === session.agentId;
  // The session can take only items its access covers; the daemon checks again and its refusal shows.
  const blocked =
    session && !mine
      ? assignBlock(
          task,
          effectiveAccessIn(board.sessionAccess, session.agentId, session.ownProjectId, board.projects),
          session.ownProjectId,
          board.projects,
        )
      : null;
  const [confirmTakeover, setConfirmTakeover] = useState(false);
  const run = (assignee: Assignee | null, takeover = false) =>
    assignTask(task.id, assignee, takeover)
      .then(() => setConfirmTakeover(false))
      .catch((err: unknown) => toast.error(errorMessage(err)));
  const held = !!task.assignee && !mine;
  return (
    <View>
      <Label theme={theme}>Assigned to</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Text style={{ fontSize: 13, color: task.assignee ? theme.colors.foreground : theme.colors.foregroundMuted }}>
          {mine ? "This session" : (title ?? "Nobody")}
        </Text>
        {session && !mine && !readOnly ? (
          <Button
            theme={theme}
            icon="UserCheck"
            label={held ? (confirmTakeover ? "Really take over?" : "Take over") : "Assign to this session"}
            disabled={blocked !== null}
            onPress={() => (held && !confirmTakeover ? setConfirmTakeover(true) : run(assigneeOf(session), held))}
          />
        ) : null}
        {task.assignee && !readOnly ? <Button theme={theme} icon="UserX" label="Unassign" onPress={() => run(null)} /> : null}
      </View>
      {blocked && !readOnly ? <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, marginTop: 6 }}>{blocked}</Text> : null}
    </View>
  );
}

/** The task's project: the current one shown as a chip; pressing it lists every project that is not archived to pick from. */
function ProjectPicker(props: {
  theme: Theme;
  projects: readonly Project[];
  value: TaskProjectId;
  onChange(projectId: TaskProjectId): void;
}) {
  const { theme, value, onChange } = props;
  const [open, setOpen] = useState(false);
  const current = props.projects.find((p) => p.id === value)?.name ?? "Unknown project";
  const projects = activeProjects(props.projects);
  const pick = (projectId: TaskProjectId) => {
    onChange(projectId);
    setOpen(false);
  };
  return (
    <View>
      <Label theme={theme}>Project</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <Chip theme={theme} icon="Folder" label={current} selected onPress={() => setOpen(!open)} />
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{open ? "pick one below" : "change"}</Text>
      </View>
      {open ? (
        <View style={{ gap: 8, marginTop: 8 }}>
          <ProjectChoices theme={theme} projects={projects} selected={value} onPick={pick} />
        </View>
      ) : null}
    </View>
  );
}
