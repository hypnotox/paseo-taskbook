import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import type { ProjectTree } from "paseo-plugin-core/contracts/better-projects";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { isWidened, nameProblem, type PaseoProject, type Project, type SessionAccess, type TaskProjectId } from "../shared/projects";
import { type ArchivedProjectCounts, formatKey, type ReleasedItem, type Task } from "../shared/tasks";
import {
  type AccessChoice,
  accessChoice,
  accessOfChoice,
  addableProjects,
  addedProjects,
  doneText,
  projectDefaultSummary,
  releasedLine,
  untoldText,
  withAdded,
  withoutAdded,
} from "./access";
import { AddedChip } from "./access-row";
import { creationFolders, type Hierarchy } from "./better-projects";
import { ChoiceSearch, FolderChoice, NewProjectForm } from "./project-forms";
import {
  type ArchivedProjectRow,
  archivedFolderLabel,
  existingProject,
  folderDefault,
  folderRows,
  type LinkRow,
  linkRows,
  matchesFolder,
  matchesProject,
  projectsList,
} from "./projects";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import {
  archiveProject,
  linkProject,
  paseoProjects,
  previewRelease,
  renameProject,
  restoreProject,
  setDefaultBoard,
  setProjectDefaultAccess,
  setProjectKey,
  unlinkProject,
} from "./store";
import { Button, Chip, inputStyle, Label, type Theme } from "./ui";

/** Paseo's projects as the daemon lists them: the folders a project can be linked to. */
interface PaseoFolders {
  /** Null until the list was read once. */
  folders: readonly PaseoProject[] | null;
  loading: boolean;
  error: string | null;
  /** Reads the list again. */
  reload(): void;
}

/** Reads Paseo's projects when the component mounts and on each `reload`, not on every render. */
function usePaseoFolders(): PaseoFolders {
  const [folders, setFolders] = useState<readonly PaseoProject[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `request` is a trigger: each reload reads the list again.
  useEffect(() => {
    let live = true;
    setLoading(true);
    paseoProjects()
      .then((next) => {
        if (!live) return;
        setFolders(next);
        setError(null);
      })
      .catch((err: unknown) => {
        if (live) setError(`Reading Paseo's projects failed: ${errorMessage(err)}`);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [request]);
  return { folders, loading, error, reload: () => setRequest((n) => n + 1) };
}

/** Both the board directory and first-item creation can start with either kind of board. */
export function NewBoardForm({
  theme,
  tree,
  projects,
  onCancel,
  onCreated,
}: {
  theme: Theme;
  tree: ProjectTree | null;
  projects: readonly Project[];
  onCancel(): void;
  onCreated?(): void;
}) {
  const paseo = usePaseoFolders();
  return (
    <View style={{ gap: 8 }}>
      <FolderStatus theme={theme} paseo={paseo} />
      <NewProjectForm
        theme={theme}
        projects={projects}
        sources={paseo.folders ? creationFolders(tree, paseo.folders, projects) : undefined}
        onCreated={onCreated}
        onCancel={onCancel}
      />
    </View>
  );
}

interface ProjectsViewProps {
  theme: Theme;
  tree: ProjectTree | null;
  hierarchy: Hierarchy;
  creating: boolean;
  onCreatingChange(open: boolean): void;
  projects: readonly Project[];
  /** The items on the board, for each project's count. */
  tasks: readonly Task[];
  /** The item counts of the archived projects, whose items are not in `tasks`. */
  archivedProjects: readonly ArchivedProjectCounts[];
  /** Narrows the list by name, key and linked folder. */
  query: string;
  /** Shows the project's tasks. */
  onOpenBoard(project: Project): void;
}

/**
 * Every project, also one without items, with its key and its linked folders; the one place where
 * a project is renamed, re-keyed, linked, unlinked, archived and restored. Archived projects are
 * listed apart, below the others. Creating one is the board's New board.
 */
export function ProjectsView({
  theme,
  tree,
  hierarchy,
  creating,
  onCreatingChange,
  projects,
  tasks,
  archivedProjects,
  query,
  onOpenBoard,
}: ProjectsViewProps) {
  const { colors } = theme;
  const paseo = usePaseoFolders();
  const [managing, setManaging] = useState<TaskProjectId | null>(null);
  const target = existingProject(projects, managing);
  // A restore must not reopen an archived project's management dialog.
  useEffect(() => {
    if (!target) setManaging(null);
  }, [target]);

  const list = projectsList(projects, archivedProjects, query);
  const counts = new Map<TaskProjectId, number>();
  for (const task of tasks) counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  return (
    <View style={{ gap: 8, marginTop: 6 }}>
      {paseo.error ? <Text style={{ fontSize: 14, color: colors.statusDanger }}>{paseo.error}</Text> : null}
      {list.active.length === 0 && list.archived.length === 0 ? (
        <Text style={muted}>{projects.length === 0 ? "No boards yet. Create one with New board." : "No board matches the search."}</Text>
      ) : null}
      {list.active.length ? (
        <View>
          <Label theme={theme}>{`Active boards · ${list.active.length}`}</Label>
          {list.active.map((project) => (
            <View
              key={project.id}
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 10,
                borderTopWidth: 1,
                borderColor: colors.border,
                paddingVertical: 12,
              }}
            >
              <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 240, gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ fontSize: 16, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{project.name}</Text>
                  <Text style={[muted, { fontWeight: "600" }]}>{project.key}</Text>
                </View>
                <Text style={muted}>
                  {`${project.kind === "meta" ? "Meta" : "Project"} · ${plural(counts.get(project.id) ?? 0, "item")} · ${plural(project.links.length, "linked folder")}`}
                </Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Button theme={theme} icon="ListTodo" label="Show tasks" onPress={() => onOpenBoard(project)} />
                <Button theme={theme} icon="Settings" label="Manage" onPress={() => setManaging(project.id)} />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {list.archived.length > 0 ? (
        <View style={{ marginTop: 6 }}>
          <Label theme={theme}>{`Archived boards · ${list.archived.length}`}</Label>
          {list.archived.map((row) => (
            <ArchivedProjectCard key={row.project.id} theme={theme} row={row} projects={projects} />
          ))}
        </View>
      ) : null}
      <Modal title="New board" open={creating} onOpenChange={onCreatingChange}>
        <Modal.Content contentContainerStyle={{ padding: 20 }}>
          {creating ? (
            <NewBoardForm
              theme={theme}
              projects={projects}
              tree={tree}
              onCancel={() => onCreatingChange(false)}
              onCreated={() => onCreatingChange(false)}
            />
          ) : null}
        </Modal.Content>
      </Modal>
      {target ? (
        <ProjectDialog
          key={target.id}
          theme={theme}
          project={target}
          projects={projects}
          tree={tree}
          paseo={paseo}
          parents={projects.filter((p) => hierarchy.get(target.id)?.parents.has(p.id))}
          childrenBoards={projects.filter((p) => hierarchy.get(target.id)?.children.has(p.id))}
          onClose={() => setManaging(null)}
        />
      ) : null}
    </View>
  );
}

interface AccessProps {
  theme: Theme;
  project: Project;
  /** Every project, archived ones too, for name validation and default-access pickers. */
  projects: readonly Project[];
  parents: readonly Project[];
  childrenBoards: readonly Project[];
}

function ProjectDialog({
  tree,
  paseo,
  onClose,
  ...access
}: AccessProps & { tree: ProjectTree | null; paseo: PaseoFolders; onClose(): void }) {
  const { theme, project, projects } = access;
  const [linking, setLinking] = useState(false);
  return (
    <Modal
      title={
        linking
          ? project.kind === "meta"
            ? "Link a folder"
            : "Replace folder"
          : project.kind === "meta"
            ? "Manage meta board"
            : "Manage project board"
      }
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content key={linking ? "link" : "manage"} contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 12 }}>
        {linking ? (
          <FolderPicker theme={theme} project={project} projects={projects} tree={tree} paseo={paseo} onDone={() => setLinking(false)} />
        ) : (
          <ProjectSettings
            {...access}
            links={linkRows(project, paseo.folders)}
            onLink={() => {
              paseo.reload();
              setLinking(true);
            }}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}

function ProjectSettings({
  theme,
  project,
  projects,
  parents,
  childrenBoards,
  links,
  onLink,
}: AccessProps & { links: readonly LinkRow[]; onLink(): void }) {
  const { colors } = theme;
  const toast = useToast();
  const [editing, setEditing] = useState<"name" | "key" | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveReleased, setArchiveReleased] = useState<readonly ReleasedItem[]>([]);
  const otherNames = projects.filter((other) => other.id !== project.id).map((other) => other.name);
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const archiveRevision = JSON.stringify({ defaultAccess: project.defaultAccess, links: project.links });
  const archiveGen = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset archive confirmation and invalidate any in-flight preview when links or default access change.
  useEffect(() => {
    archiveGen.current += 1;
    setConfirmArchive(false);
    setArchiveBusy(false);
    setArchiveReleased([]);
    return () => {
      archiveGen.current += 1;
    };
  }, [archiveRevision]);

  // Archiving takes the items from the sessions that hold them, and when default access is widened
  // also releases cross-project items held by `"default"` sessions in this project's linked folders.
  const archive = () => {
    if (archiveBusy) return;
    if (!confirmArchive) {
      if (project.links.length === 0 || !isWidened(project.defaultAccess)) {
        setArchiveReleased([]);
        return setConfirmArchive(true);
      }
      const gen = archiveGen.current;
      setArchiveBusy(true);
      previewRelease({ kind: "archive-project", id: project.id })
        .then((result) => {
          if (archiveGen.current !== gen) return;
          if (!result.ok) throw new Error(result.message);
          setArchiveReleased(result.released);
          setConfirmArchive(true);
        })
        .catch((err: unknown) => {
          if (archiveGen.current === gen) toast.error(errorMessage(err));
        })
        .finally(() => {
          if (archiveGen.current === gen) setArchiveBusy(false);
        });
      return;
    }
    const gen = archiveGen.current;
    setArchiveBusy(true);
    archiveProject(project.id)
      .then((outcome) => {
        toast.show(doneText(`Archived ${project.name}`, outcome.released), { variant: "success" });
        const untold = untoldText(outcome.untold);
        if (untold) toast.error(untold);
      })
      .catch((err: unknown) => {
        toast.error(errorMessage(err));
        if (archiveGen.current === gen) {
          setConfirmArchive(false);
          setArchiveReleased([]);
        }
      })
      .finally(() => {
        if (archiveGen.current === gen) setArchiveBusy(false);
      });
  };

  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 4 }}>
        {editing === "name" ? (
          <InlineEdit
            theme={theme}
            label="Project name"
            initial={project.name}
            problem={(text) => nameProblem(text, otherNames)}
            save={(text) => renameProject(project.id, text).then((saved) => `Renamed to ${saved.name}`)}
            onClose={() => setEditing(null)}
          />
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ flex: 1, fontSize: 18, fontWeight: "600", color: colors.foreground }}>{project.name}</Text>
            <Button
              kind="quiet"
              theme={theme}
              icon="Pencil"
              label="Rename"
              disabled={editing !== null}
              onPress={() => setEditing("name")}
            />
          </View>
        )}
        {editing === "key" ? (
          <InlineEdit
            theme={theme}
            label="Project key"
            initial={project.key}
            asKey
            save={(text) => setProjectKey(project.id, text).then((saved) => `Key is now ${saved.key}`)}
            onClose={() => setEditing(null)}
          />
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 10, rowGap: 4 }}>
              <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{project.key}</Text>
              <Text style={[muted, { maxWidth: "100%" }]}>{`Next item ${formatKey(project.key, "task", project.next)}`}</Text>
              <Text style={[muted, { maxWidth: "100%" }]}>{`Next note ${formatKey(project.key, "note", project.nextNote)}`}</Text>
            </View>
            <Button
              kind="quiet"
              theme={theme}
              icon="Pencil"
              label="Change key"
              disabled={editing !== null}
              onPress={() => setEditing("key")}
            />
          </View>
        )}
        {project.formerKeys.length ? <Text style={muted}>{`Formerly ${project.formerKeys.join(", ")}`}</Text> : null}
        {parents.length ? <Text style={muted}>{`Under ${parents.map((p) => p.name).join(", ")}`}</Text> : null}
        {childrenBoards.length ? <Text style={muted}>{`Children · ${childrenBoards.map((p) => p.key).join(", ")}`}</Text> : null}
      </View>
      <FolderLinks theme={theme} project={project} projects={projects} links={links} editing={editing !== null} onLink={onLink} />
      <DefaultAccessSection theme={theme} project={project} projects={projects} parents={parents} childrenBoards={childrenBoards} />
      <View style={{ gap: 10, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
        {confirmArchive ? (
          <View style={{ gap: 8 }}>
            <Text style={muted}>
              Archiving hides {project.name} and its items and releases items held by sessions. You can restore the board later.
              {project.kind === "project" ? " Its folder stays reserved." : null}
            </Text>
            {archiveReleased.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 14, color: colors.foreground }}>
                  This also releases items in other boards held through {project.name}’s default access.
                </Text>
                {archiveReleased.map((item) => (
                  <Text key={item.key} style={{ fontSize: 14, color: colors.foreground }}>
                    {`· ${releasedLine(item)}`}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {confirmArchive ? (
            <>
              <Button
                theme={theme}
                kind="danger"
                icon="Archive"
                label="Really archive?"
                disabled={archiveBusy || editing !== null}
                onPress={archive}
              />
              <Button kind="quiet" theme={theme} label="Cancel" disabled={archiveBusy} onPress={() => setConfirmArchive(false)} />
            </>
          ) : (
            <Button
              kind="quiet"
              theme={theme}
              icon="Archive"
              label="Archive board"
              disabled={archiveBusy || editing !== null}
              onPress={archive}
            />
          )}
        </View>
      </View>
    </View>
  );
}

function FolderLinks({
  theme,
  project,
  projects,
  links,
  editing,
  onLink,
}: {
  editing: boolean;
  theme: Theme;
  project: Project;
  projects: readonly Project[];
  links: readonly LinkRow[];
  onLink(): void;
}) {
  const { colors } = theme;
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const toast = useToast();
  const confirmation = useReleaseConfirmation(JSON.stringify(project.links));
  const meta = project.kind === "meta";
  const pending = confirmation.pending?.change;
  const unlink = (link: LinkRow) =>
    confirmation.request({ kind: "unlink", id: project.id, paseoProjectId: link.paseoProjectId }, "unlink", async (detached) => {
      confirmation.report(
        `Unlinked ${link.rootPath ?? link.name ?? "the folder"} from ${project.name}`,
        await unlinkProject(project.id, link.paseoProjectId, detached),
      );
    });

  return (
    <View style={{ gap: 10, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{meta ? "Linked folders" : "Linked folder"}</Text>
        <Button
          theme={theme}
          icon="Link"
          label={meta ? "Link a folder" : "Replace folder"}
          disabled={editing || confirmation.busy}
          kind="quiet"
          onPress={onLink}
        />
      </View>
      <Text style={muted}>
        {links.length
          ? "New items go to the folder’s project board unless you choose a meta board as default."
          : "Link folders to give their sessions access to this board. A folder can join several meta boards."}
      </Text>
      {links.map((link) => {
        const { current, action } = folderDefault(projects, project, link.paseoProjectId);
        return (
          <View key={link.paseoProjectId} style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon
                name={link.dangling ? "TriangleAlert" : "Folder"}
                size={14}
                color={link.dangling ? colors.statusWarning : colors.foregroundMuted}
              />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ fontSize: 14, color: colors.foreground }}>{link.rootPath ?? link.name ?? link.paseoProjectId}</Text>
                <Text style={muted}>
                  {link.dangling ? "No longer listed in Paseo" : `Default for new items · ${current?.name ?? "None"}`}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {!link.dangling && action ? (
                <Button
                  theme={theme}
                  label={action.label}
                  disabled={confirmation.busy}
                  onPress={() =>
                    void confirmation.write(async () => {
                      await setDefaultBoard(link.paseoProjectId, action.id);
                      toast.show(current?.id === project.id ? "Reset default board" : `New items default to ${project.name}`, {
                        variant: "success",
                      });
                    })
                  }
                />
              ) : null}
              {meta ? (
                <Button
                  theme={theme}
                  label={link.dangling ? "Remove" : "Unlink"}
                  disabled={confirmation.busy}
                  onPress={() => void unlink(link)}
                />
              ) : null}
            </View>
            {pending?.kind === "unlink" && pending.paseoProjectId === link.paseoProjectId ? (
              <ReleaseConfirm theme={theme} confirmation={confirmation} />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const DEFAULT_CHOICES: readonly { choice: AccessChoice; label: string }[] = [
  { choice: "own", label: "No extras" },
  { choice: "all", label: "All boards" },
  { choice: "selected", label: "Selected" },
];

/**
 * Extra access for sessions in this board's folders without an explicit override.
 * Uses its own release confirmation so it never collides with Linked folders.
 */
function DefaultAccessSection({ theme, project, projects, parents, childrenBoards }: AccessProps) {
  const { colors } = theme;
  const revision = JSON.stringify({
    id: project.id,
    defaultAccess: project.defaultAccess,
    links: project.links,
    children: childrenBoards.map((child) => child.id),
  });
  const [selectingAt, setSelectingAt] = useState<string | null>(null);
  const [addingAt, setAddingAt] = useState<string | null>(null);
  const selecting = selectingAt === revision;
  const adding = addingAt === revision;
  const confirmation = useReleaseConfirmation(revision);
  const savedChoice = accessChoice(project.defaultAccess, project.id, false);
  const choice = accessChoice(project.defaultAccess, project.id, selecting);
  const chips = addedProjects(project.defaultAccess, project.id, projects);
  const addable = addableProjects(project.defaultAccess, project.id, projects);
  const [query, setQuery] = useState("");
  const shown = addable.filter((target) => matchesProject(target, query));
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const showPicker = adding || chips.length === 0;
  const childrenToAdd = childrenBoards.filter((child) => addable.includes(child));

  const change = (next: SessionAccess) => {
    if (confirmation.busy) return;
    void confirmation.request({ kind: "project-default-access", id: project.id, access: next }, "change default access", async () => {
      const outcome = await setProjectDefaultAccess(project.id, next);
      confirmation.report(`Updated default access for ${project.name}`, outcome);
      setQuery("");
      setSelectingAt(null);
      setAddingAt(null);
    });
  };

  const choose = (picked: AccessChoice) => {
    if (confirmation.busy) return;
    const next = accessOfChoice(picked);
    if (next === null) {
      confirmation.cancel();
      setAddingAt(revision);
      if (savedChoice !== "selected") setSelectingAt(revision);
      return;
    }
    setSelectingAt(null);
    setAddingAt(null);
    if (picked !== savedChoice) change(next);
    else confirmation.cancel();
  };

  return (
    <View style={{ gap: 10, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
      <View style={{ gap: 5 }}>
        <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>Default access</Text>
        <Text style={muted}>
          Sessions start with all boards linked to their folder. Each linked board can grant extra access. These grants work one way and
          don’t include another board’s grants.
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {DEFAULT_CHOICES.map((entry) => (
          <Chip
            key={entry.choice}
            theme={theme}
            label={entry.label}
            selected={choice === entry.choice}
            onPress={() => choose(entry.choice)}
          />
        ))}
      </View>
      {choice === "selected" ? (
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            {chips.map((target) => (
              <AddedChip
                key={target.id}
                theme={theme}
                project={target}
                removeLabel={`Remove ${target.name} from ${project.name}'s default access`}
                onRemove={() => change(withoutAdded(project.defaultAccess, target.id, project.id))}
              />
            ))}
            {chips.length > 0 && addable.length > 0 ? (
              <Chip
                theme={theme}
                icon={showPicker ? "ChevronUp" : "Plus"}
                label={showPicker ? "Hide" : "Add"}
                onPress={() => setAddingAt(showPicker ? null : revision)}
              />
            ) : null}
          </View>
          {addable.length === 0 ? (
            <Text style={muted}>{chips.length === 0 ? "There is no other board to add." : "Every other board is added."}</Text>
          ) : showPicker ? (
            <View style={{ gap: 4 }}>
              <Text style={muted}>{`Choose the extra boards that ${project.name} grants by default.`}</Text>
              {parents.length || childrenBoards.length ? (
                <Text style={muted}>Moving projects in Better Projects won’t change access.</Text>
              ) : null}
              <ChoiceSearch theme={theme} count={addable.length} query={query} onChange={setQuery} placeholder="Search boards" />
              {shown.length === 0 ? <Text style={muted}>No matching boards.</Text> : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {childrenToAdd.length > 1 && !query.trim() ? (
                  <Chip
                    theme={theme}
                    icon="Plus"
                    label={`Add direct children (${childrenToAdd.length})`}
                    onPress={() => change(childrenToAdd.reduce((access, child) => withAdded(access, child.id), project.defaultAccess))}
                  />
                ) : null}
                {shown.map((target) => (
                  <Chip
                    key={target.id}
                    theme={theme}
                    icon="Plus"
                    label={`${parents.includes(target) ? "Parent · " : childrenBoards.includes(target) ? "Child · " : ""}${target.name} · ${target.key}`}
                    onPress={() => change(withAdded(project.defaultAccess, target.id))}
                  />
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
    </View>
  );
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** An archived project: its name, key, item counts and the folders still linked to it, with Restore. */
function ArchivedProjectCard({ theme, row, projects }: { theme: Theme; row: ArchivedProjectRow; projects: readonly Project[] }) {
  const { colors } = theme;
  const toast = useToast();
  const [restoring, setRestoring] = useState(false);
  const { project, onBoard, archived } = row;
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const counts = onBoard + archived === 0 ? "No items" : `${plural(onBoard, "item")} on its board · ${archived} archived`;
  const folders = project.links.map(archivedFolderLabel);
  const defaultSummary = projectDefaultSummary(project, projects);

  const restore = () => {
    if (restoring) return;
    setRestoring(true);
    restoreProject(project.id)
      .then(() => toast.show(`Restored ${project.name}`, { variant: "success" }))
      .catch((err: unknown) => {
        toast.error(errorMessage(err));
        setRestoring(false);
      });
  };

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 10,
        paddingVertical: 12,
        borderTopWidth: 1,
        borderColor: colors.border,
      }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 320, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Archive" size={14} color={colors.foregroundMuted} />
          <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foregroundMuted, flexShrink: 1 }}>{project.name}</Text>
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foregroundMuted }}>{project.key}</Text>
        </View>
        <Text
          style={muted}
        >{`${project.kind === "meta" ? "Meta" : "Project"} · Archived ${project.archivedAt?.slice(0, 10) ?? ""} · ${counts}`}</Text>
        <Text style={muted}>{folders.length === 0 ? "No folder linked." : `Linked folders · ${folders.join(", ")}`}</Text>
        {defaultSummary ? <Text style={muted}>{`Default access on restore · ${defaultSummary}`}</Text> : null}
      </View>
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} icon="ArchiveRestore" label="Restore" disabled={restoring} onPress={restore} />
      </View>
    </View>
  );
}

interface InlineEditProps {
  theme: Theme;
  label: string;
  initial: string;
  /** The text is a project key: upper-case, at most 10 long. */
  asKey?: boolean;
  /** Why the text cannot be saved, shown while typing; the store has the last word either way. */
  problem?(text: string): string | null;
  /** Saves the text and answers with the line to show; a failure keeps the field open with the store's message. */
  save(text: string): Promise<string>;
  onClose(): void;
}

/** One of a project's texts in a field with Save and Cancel, in place. */
function InlineEdit({ theme, label, initial, asKey, problem, save, onClose }: InlineEditProps) {
  const { colors } = theme;
  const toast = useToast();
  const [text, setText] = useState(initial);
  const [saving, setSaving] = useState(false);
  const why = text.trim() ? (problem?.(text) ?? null) : null;
  const submit = () => {
    if (saving || !text.trim() || why) return;
    setSaving(true);
    save(text)
      .then((done) => {
        toast.show(done, { variant: "success" });
        onClose();
      })
      .catch((err: unknown) => {
        toast.error(errorMessage(err));
        setSaving(false);
      });
  };
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <TextInput
          autoFocus
          accessibilityLabel={label}
          value={text}
          onChangeText={(value) => setText(asKey ? value.toUpperCase() : value)}
          onSubmitEditing={submit}
          autoCapitalize={asKey ? "characters" : "sentences"}
          maxLength={asKey ? 10 : undefined}
          style={[inputStyle(theme), asKey ? { width: 128 } : { flexGrow: 1, flexShrink: 1, flexBasis: 164 }]}
        />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Button theme={theme} kind="primary" label="Save" disabled={saving || !text.trim() || why !== null} onPress={submit} />
          <Button kind="quiet" theme={theme} label="Cancel" onPress={onClose} />
        </View>
      </View>
      {why ? <Text style={{ fontSize: 14, color: colors.statusDanger }}>{why}</Text> : null}
    </View>
  );
}

interface PickerProps {
  theme: Theme;
  tree: ProjectTree | null;
  /** The project the picked folder is linked to. */
  project: Project;
  projects: readonly Project[];
  paseo: PaseoFolders;
  onDone(): void;
}

function FolderStatus({ theme, paseo }: { theme: Theme; paseo: PaseoFolders }) {
  if (paseo.error)
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Text style={{ fontSize: 14, color: theme.colors.statusDanger, flexShrink: 1 }}>{paseo.error}</Text>
        <Button theme={theme} icon="RotateCcw" label="Try again" disabled={paseo.loading} onPress={paseo.reload} />
      </View>
    );
  return paseo.loading ? <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted }}>Reading Paseo folders…</Text> : null;
}

/** A matching Better Projects key prioritizes a folder only among the eligible choices. */
function FolderPicker({ theme, project, projects, tree, paseo, onDone }: PickerProps) {
  const { colors } = theme;
  const [query, setQuery] = useState("");
  const confirmation = useReleaseConfirmation(JSON.stringify({ query, links: project.links }));
  const pending = confirmation.pending?.change;
  const linking = confirmation.busy;
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const rows = folderRows(paseo.folders ?? [], projects, project, tree);
  const match = (row: (typeof rows)[number]) => row.hint?.owner?.id === project.id;
  const shown = rows
    .filter(({ folder, hint }) => matchesFolder(folder, query, hint?.key))
    .sort((a, b) => Number(match(b)) - Number(match(a)));
  const previous = project.kind === "project" ? project.links[0] : null;
  const pick = (folder: PaseoProject) => {
    if (linking) return;
    void confirmation.request(
      { kind: "link", id: project.id, paseoProjectId: folder.id },
      previous ? "replace the folder" : "link",
      async (detached) => {
        const outcome = await linkProject(project.id, folder.id, detached);
        confirmation.report(`Linked ${folder.rootPath} to ${project.name}`, outcome);
        onDone();
      },
    );
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row" }}>
        <Button kind="quiet" theme={theme} label="Back" icon="ArrowLeft" onPress={onDone} disabled={linking} />
      </View>
      <Text style={muted}>
        {previous
          ? `Replace ${previous.rootPath ?? previous.name ?? previous.paseoProjectId} as the folder for ${project.name}. Only folders without a project board are available.`
          : `Add a folder to ${project.name}. It keeps its other boards.`}
      </Text>
      <ChoiceSearch theme={theme} count={rows.length} query={query} onChange={setQuery} placeholder="Search folders or keys" />
      <FolderStatus theme={theme} paseo={paseo} />
      {paseo.folders !== null && rows.length === 0 ? (
        <Text style={muted}>
          {paseo.folders.length === 0
            ? "Paseo has no projects to link."
            : previous
              ? "Every folder already has a project board. Archived boards keep their folders."
              : `Every folder in Paseo is linked to ${project.name} already.`}
        </Text>
      ) : null}
      {rows.length > 0 && shown.length === 0 ? <Text style={muted}>No matching folders.</Text> : null}
      {shown.map((row) => (
        <View key={row.folder.id}>
          <FolderChoice
            theme={theme}
            folder={row.folder}
            hint={match(row) ? `Matches Better Projects ${row.hint?.key}` : undefined}
            disabled={linking}
            onPress={() => pick(row.folder)}
          />
          {pending?.kind === "link" && pending.paseoProjectId === row.folder.id ? (
            <ReleaseConfirm theme={theme} confirmation={confirmation} />
          ) : null}
        </View>
      ))}
    </View>
  );
}
