import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ScrollView as NativeScroll, Pressable, Text, View } from "react-native";
import { activeProjects, type Project, type TaskProjectId } from "../shared/projects";
import {
  type Actor,
  type Assignee,
  actorLabel,
  type Draft,
  describeEvent,
  type ItemStatus,
  type Kind,
  keyLookup,
  parseKey,
  resolveKey,
  STATUS_LABEL,
  sourcesOf,
  type Task,
  type TaskEvent,
} from "../shared/tasks";
import { assignBlock, assigneeOf, type DialogSession, effectiveAccessIn } from "./access";
import { AttachmentsSection } from "./attachments";
import {
  DraftSaves,
  type DraftSink,
  DraftWriter,
  draftScopeOf,
  formOf,
  isTask,
  type NewTask,
  parentAfterMove,
  restoreFrom,
} from "./drafts";
import { ItemProperties } from "./item-properties";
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
import { Button, inputStyle, Label, type Theme } from "./ui";

const saves = new DraftSaves();

interface EditorProps {
  theme: Theme;
  projects: readonly Project[];
  /** An existing item to edit, or the start of a new one. */
  target: Task | NewTask;
  /** Only the board's explicit New action should open the keyboard on mount. */
  autoFocus?: boolean;
  onDone(task: Task | null): void;
  onCancel?: (() => void) | undefined;
  /** Shown for an existing item; puts a reference to it into the agent's prompt. */
  onInsert?: ((task: Task) => void) | undefined;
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
  const { tasks, projects } = useBoard();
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
    const active = new Set(activeProjects(projects).map((project) => project.id));
    return [...tasks, ...related.filter((task) => active.has(task.projectId) && !onBoard.has(task.id))];
  }, [tasks, projects, related]);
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
  const [deleting, setDeleting] = useState(false);
  const saving = confirmation.busy || deleting;
  const scroll = useRef<NativeScroll>(null);
  useLayoutEffect(() => {
    if (confirmation.pending) scroll.current?.scrollTo({ y: 0, animated: false });
  }, [confirmation.pending]);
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
    setConfirmDelete(false);
    setExpanded(false);
    writer.rebase(fields, isTask(stored) ? stored.updatedAt : null);
  };

  // Only a task has an epic.
  const changeKind = (next: Kind) => {
    setKind(next);
    if (next !== "task") setParentId(null);
  };
  const changeProject = (next: TaskProjectId) => {
    setProjectId(next);
    setParentId(parentAfterMove(projects, items, parentId, next));
  };

  const save = () => {
    if (!title.trim() || saving || confirmation.pending) return;
    setConfirmDelete(false);
    // Let the store validate an unchanged parent against the destination, even if its board is archived.
    const parent = kind === "task" ? parentId : null;
    const fields = { kind, title, description, status, projectId, ...(parent === existing?.parentId ? {} : { parentId: parent }) };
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
    if (!existing || saving) return;
    if (!confirmDelete) return setConfirmDelete(true);
    setDeleting(true);
    deleteTask(existing.id)
      .then(() => {
        void writer.finish();
        toast.show(`Deleted ${existing.key}`);
        if (mounted.current) onDone(null);
      })
      .catch((err: unknown) => {
        setDeleting(false);
        toast.error(`Deleting failed: ${errorMessage(err)}`);
      });
  };

  const sources = existing ? sourcesOf(existing, items) : [];
  const destination = projects.find((project) => project.id === projectId);
  const { colors } = theme;
  const muted = { fontSize: 13, color: colors.foregroundMuted };
  const draftNotice = notice ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 8, backgroundColor: colors.surface0 }}>
      <Text style={{ ...muted, flex: 1, color: notice.taskChanged ? colors.statusWarning : colors.foreground }}>
        {notice.taskChanged ? "Draft restored. Saving will overwrite newer changes to this item." : "Unsaved draft restored"}
      </Text>
      <Button theme={theme} icon="RotateCcw" label="Discard" onPress={() => showStored(target)} />
    </View>
  ) : null;
  const titleStyle = {
    ...inputStyle(theme),
    fontSize: 18,
    fontWeight: "600" as const,
    lineHeight: 24,
    minHeight: 46,
    backgroundColor: colors.surface0,
  };
  const titleField = (
    <TextInput
      autoFocus={autoFocus}
      accessibilityLabel={`${kind} title`}
      value={title}
      editable={!saving}
      onChangeText={setTitle}
      placeholder={kind === "note" ? "What's on your mind?" : kind === "epic" ? "Epic title" : "Task title"}
      placeholderTextColor={colors.foregroundMuted}
      onSubmitEditing={save}
      multiline={!!existing}
      submitBehavior="blurAndSubmit"
      returnKeyType="done"
      style={
        existing
          ? { ...titleStyle, position: "absolute", inset: 0, textAlignVertical: "top" }
          : { ...inputStyle(theme), flex: 1, minWidth: 0 }
      }
    />
  );
  const details = (
    <View style={{ gap: 10 }}>
      <ItemProperties
        key={notice ? "restored" : "stored"}
        theme={theme}
        projects={projects}
        items={items}
        selfId={existing?.id ?? null}
        kind={kind}
        status={status}
        projectId={projectId}
        parentId={parentId}
        onKind={changeKind}
        onStatus={setStatus}
        onProject={changeProject}
        onParent={setParentId}
      />
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>Description</Text>
          <Text style={muted}>Markdown</Text>
        </View>
        <TextInput
          accessibilityLabel="Description"
          value={description}
          editable={!saving}
          onChangeText={setDescription}
          placeholder="Add details, context or ideas…"
          placeholderTextColor={colors.foregroundMuted}
          multiline
          onLayout={(event) => setDescriptionWidth(event.nativeEvent.layout.width)}
          style={[
            inputStyle(theme, true),
            { backgroundColor: colors.surface0, height: descriptionHeight(description, descriptionWidth), lineHeight: LINE_HEIGHT },
          ]}
        />
      </View>
    </View>
  );
  if (!existing)
    return (
      <View style={{ gap: 10 }} pointerEvents={saving ? "none" : "auto"}>
        {draftNotice}
        <View style={{ flexDirection: "row", gap: 8 }}>
          {titleField}
          <Button theme={theme} kind="primary" icon="Plus" label="Add" onPress={save} disabled={!title.trim() || saving} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {!expanded ? (
            <Text style={{ ...muted, flexGrow: 1, flexShrink: 1, minWidth: 100 }}>
              {`${destination?.name ?? "Unknown board"} · ${kind === "epic" ? "Epic · " : ""}${STATUS_LABEL[status]}`}
            </Text>
          ) : null}
          <Button
            theme={theme}
            kind="quiet"
            icon={expanded ? "ChevronUp" : "ChevronDown"}
            label="Details"
            onPress={() => setExpanded(!expanded)}
          />
          {onCancel ? <Button theme={theme} kind="quiet" label="Cancel" onPress={onCancel} /> : null}
        </View>
        {expanded ? (
          <>
            {details}
            <AttachmentsSection theme={theme} task={null} />
          </>
        ) : null}
      </View>
    );

  const divider = { borderTopWidth: 1, borderColor: colors.border, paddingTop: 16 };
  return (
    <View style={{ flexShrink: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderBottomWidth: 1, borderColor: colors.border }}>
        {onCancel ? <Button theme={theme} kind="quiet" icon="ArrowLeft" label="Back" onPress={onCancel} /> : null}
        <Text style={{ ...muted, flex: 1, fontWeight: "600" }}>{`Edit ${existing.key}`}</Text>
        <Button
          theme={theme}
          kind="primary"
          icon="Check"
          label="Save"
          disabled={!title.trim() || saving || !!confirmation.pending}
          onPress={save}
        />
      </View>
      <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
        <View style={{ gap: 16 }} pointerEvents={saving ? "none" : "auto"}>
          <ReleaseConfirm theme={theme} confirmation={confirmation} />
          {draftNotice}
          <View style={{ gap: 6 }}>
            <View>
              {/* Size the input from matching text. Measuring the input itself loops on web. */}
              <Text aria-hidden numberOfLines={4} style={{ ...titleStyle, opacity: 0 }}>
                {title}
              </Text>
              {titleField}
            </View>
            {details}
          </View>
          {existing.kind === "epic" ? <EpicProgress theme={theme} epic={existing} /> : null}
          {sources.length > 0 ? <Text style={muted}>{`From note ${sources.map((note) => note.key).join(", ")}`}</Text> : null}
          <View style={{ ...divider, gap: 14 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Zap" size={14} color={colors.foregroundMuted} />
              <Text style={{ ...muted, flexShrink: 1 }}>Changes here apply immediately</Text>
            </View>
            <AttachmentsSection theme={theme} task={existing} />
            {existing.kind === "note" ? <ProducedLinks theme={theme} note={existing} items={items} /> : null}
            {existing.assignee || session ? <AssigneeLine theme={theme} task={existing} session={session} /> : null}
          </View>
          <View style={{ ...divider, gap: 8 }}>
            {onInsert ? (
              <View style={{ alignItems: "flex-start" }}>
                <Button theme={theme} icon="TextCursorInput" label="Insert saved item in prompt" onPress={() => onInsert(existing)} />
              </View>
            ) : null}
            <History theme={theme} task={existing} items={items} session={session} />
            {!confirmDelete ? (
              <View style={{ alignItems: "flex-end" }}>
                <Button
                  theme={theme}
                  kind="quiet"
                  icon="Trash2"
                  label="Delete"
                  disabled={saving || !!confirmation.pending}
                  onPress={remove}
                />
              </View>
            ) : (
              <View style={{ gap: 10 }} onLayout={() => scroll.current?.scrollToEnd({ animated: false })}>
                <Text
                  style={{ color: colors.foreground, fontSize: 14 }}
                >{`Permanently delete ${existing.key} and its attachments? This cannot be undone.`}</Text>
                <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                  <Button theme={theme} kind="danger" icon="Trash2" label="Really delete?" disabled={saving} onPress={remove} />
                  <Button theme={theme} label="Cancel" disabled={saving} onPress={() => setConfirmDelete(false)} />
                </View>
              </View>
            )}
          </View>
        </View>
      </ScrollView>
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
      <Label theme={theme}>Linked tasks and epics</Label>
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
              style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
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
            accessibilityLabel="Task or epic key"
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
interface HistoryProps {
  theme: Theme;
  task: Task;
  items: readonly Task[];
  session?: DialogSession | undefined;
}

export function History(props: HistoryProps) {
  const [open, setOpen] = useState(false);
  const color = props.theme.colors.foregroundMuted;
  return (
    <View style={{ gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", minHeight: 40 }}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={color} />
        <Text style={{ fontSize: 14, fontWeight: "600", color }}>History</Text>
      </Pressable>
      {open ? <HistoryEvents {...props} /> : null}
    </View>
  );
}

function HistoryEvents(props: HistoryProps) {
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
      ? assignBlock(task, effectiveAccessIn(board.sessionAccess, session.agentId, session.own, board.projects), session.own, board.projects)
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
