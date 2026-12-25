import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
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
import { creationFolders, type Hierarchy, keyHint, type ProjectTree } from "./better-projects";
import { NewProjectForm } from "./project-forms";
import {
  type ArchivedProjectRow,
  existingProject,
  type FolderRow,
  folderRows,
  type LinkRow,
  linkRows,
  moveNote,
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
 * listed apart, below the others. Creating one is the board's New project.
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
  const [linking, setLinking] = useState<TaskProjectId | null>(null);
  const list = projectsList(projects, archivedProjects, query);
  const target = existingProject(projects, linking);
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  return (
    <View style={{ gap: 10, marginTop: 6 }}>
      <Text style={muted}>
        A project is the taskbook's own. Link the folders whose sessions work on it: two checkouts of one repository can share a project.
      </Text>
      {paseo.error ? <Text style={{ fontSize: 12, color: colors.statusDanger }}>{paseo.error}</Text> : null}
      {list.active.length === 0 && list.archived.length === 0 ? (
        <Text style={muted}>
          {projects.length === 0 ? "No projects yet. Create one with New project." : "No project matches the search."}
        </Text>
      ) : null}
      {list.active.map((project) => (
        <ProjectCard
          key={project.id}
          theme={theme}
          project={project}
          projects={projects}
          links={linkRows(project, paseo.folders)}
          parents={projects.filter((p) => hierarchy.get(project.id)?.parents.has(p.id))}
          childrenBoards={projects.filter((p) => hierarchy.get(project.id)?.children.has(p.id))}
          items={tasks.filter((task) => task.projectId === project.id).length}
          onLink={() => {
            paseo.reload();
            setLinking(project.id);
          }}
          onOpenBoard={() => onOpenBoard(project)}
        />
      ))}
      {list.archived.length > 0 ? (
        <View style={{ gap: 10, marginTop: 6 }}>
          <Label theme={theme}>{`Archived projects · ${list.archived.length}`}</Label>
          {list.archived.map((row) => (
            <ArchivedProjectCard key={row.project.id} theme={theme} row={row} projects={projects} />
          ))}
        </View>
      ) : null}
      <Modal title="New project" open={creating} onOpenChange={onCreatingChange}>
        <Modal.Content>
          {creating ? (
            <NewProjectForm
              theme={theme}
              projects={projects}
              sources={creationFolders(tree, paseo.folders ?? [], projects)}
              onCreated={() => onCreatingChange(false)}
              onCancel={() => onCreatingChange(false)}
            />
          ) : null}
        </Modal.Content>
      </Modal>
      <Modal
        title={target ? `Link a folder to ${target.name}` : "Link a folder"}
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setLinking(null);
        }}
      >
        <Modal.Content>
          {target ? (
            <FolderPicker theme={theme} project={target} projects={projects} tree={tree} paseo={paseo} onDone={() => setLinking(null)} />
          ) : null}
        </Modal.Content>
      </Modal>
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

interface CardProps extends AccessProps {
  links: readonly LinkRow[];
  /** How many of its items are on the board. */
  items: number;
  onLink(): void;
  onOpenBoard(): void;
}

function ProjectCard({ theme, project, projects, parents, childrenBoards, links, items, onLink, onOpenBoard }: CardProps) {
  const { colors } = theme;
  const toast = useToast();
  const confirmation = useReleaseConfirmation();
  const [editing, setEditing] = useState<"name" | "key" | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveReleased, setArchiveReleased] = useState<readonly ReleasedItem[]>([]);
  const otherNames = projects.filter((other) => other.id !== project.id).map((other) => other.name);
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const former = project.formerKeys.length > 0 ? ` · formerly ${project.formerKeys.join(", ")}` : "";
  const numbering = `Next ${formatKey(project.key, "task", project.next)}, note ${formatKey(project.key, "note", project.nextNote)}${former}`;
  const count = items === 0 ? "No items on the board" : `${items} item${items === 1 ? "" : "s"} on the board`;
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

  // The folder's sessions lose their own project, which can release items they hold.
  const unlink = (link: LinkRow) =>
    confirmation.request({ kind: "unlink", paseoProjectId: link.paseoProjectId }, "unlink", async () => {
      confirmation.report(
        `Unlinked ${link.rootPath ?? link.name ?? "the folder"} from ${project.name}`,
        await unlinkProject(link.paseoProjectId),
      );
    });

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
    <View style={{ gap: 10, padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{project.name}</Text>
          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foregroundMuted }}>{project.key}</Text>
        </View>
        <Text style={muted}>{`${numbering} · ${count}`}</Text>
        {parents.length ? <Text style={muted}>{`Under ${parents.map((p) => p.name).join(", ")}`}</Text> : null}
        {childrenBoards.length ? <Text style={muted}>{`Children · ${childrenBoards.map((p) => p.key).join(", ")}`}</Text> : null}
      </View>
      {editing === "name" ? (
        <InlineEdit
          theme={theme}
          label="Name"
          initial={project.name}
          problem={(text) => nameProblem(text, otherNames)}
          save={(text) => renameProject(project.id, text).then((saved) => `Renamed to ${saved.name}`)}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {editing === "key" ? (
        <InlineEdit
          theme={theme}
          label="Key"
          initial={project.key}
          asKey
          save={(text) => setProjectKey(project.id, text).then((saved) => `Key is now ${saved.key}`)}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <View style={{ gap: 6 }}>
        <Label theme={theme}>Linked folders</Label>
        {links.length === 0 ? <Text style={muted}>No folder linked, so no session has this project as its own.</Text> : null}
        {links.map((link) => (
          <View key={link.paseoProjectId} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon
              name={link.dangling ? "TriangleAlert" : "Folder"}
              size={14}
              color={link.dangling ? colors.statusWarning : colors.foregroundMuted}
            />
            <View style={{ flex: 1, gap: 1 }}>
              <Text style={{ fontSize: 13, color: colors.foreground }}>{link.rootPath ?? "Unknown path"}</Text>
              <Text style={muted}>
                {link.dangling ? `${link.name ?? "Unknown name"} · no longer a project in Paseo` : (link.name ?? "Unknown name")}
              </Text>
            </View>
            <Button
              theme={theme}
              label={link.dangling ? "Remove" : "Unlink"}
              disabled={confirmation.busy}
              onPress={() => void unlink(link)}
            />
          </View>
        ))}
        <ReleaseConfirm theme={theme} confirmation={confirmation} />
      </View>
      <DefaultAccessSection theme={theme} project={project} projects={projects} parents={parents} childrenBoards={childrenBoards} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button theme={theme} icon="Link" label="Link a folder" onPress={onLink} />
        <Button theme={theme} icon="Pencil" label="Rename" onPress={() => setEditing("name")} />
        <Button theme={theme} icon="Hash" label="Change key" onPress={() => setEditing("key")} />
        <Button theme={theme} icon="ListTodo" label="Show tasks" onPress={onOpenBoard} />
        <Button
          theme={theme}
          kind={confirmArchive ? "danger" : "plain"}
          icon="Archive"
          label={confirmArchive ? "Really archive?" : "Archive"}
          disabled={archiveBusy}
          onPress={archive}
        />
      </View>
      {confirmArchive ? (
        <View style={{ gap: 4 }}>
          <Text style={muted}>
            Archiving takes the project and its items off the board and out of every session's reach, and releases the items sessions hold
            in it. Restore brings it back as it was.
          </Text>
          {archiveReleased.length > 0 ? (
            <View style={{ gap: 2 }}>
              <Text style={{ fontSize: 12, color: colors.statusWarning }}>
                Also releases these items in other projects held via {project.name}'s default access:
              </Text>
              {archiveReleased.map((item) => (
                <Text key={item.key} style={{ fontSize: 12, color: colors.foreground }}>
                  {`· ${releasedLine(item)}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const DEFAULT_CHOICES: readonly { choice: AccessChoice; label: string }[] = [
  { choice: "own", label: "Own project" },
  { choice: "all", label: "All projects" },
  { choice: "selected", label: "Selected" },
];

/**
 * A project's default board access for sessions whose own project is this one and whose access was
 * not overridden. Uses its own release confirmation so it never collides with Linked folders.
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
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const showPicker = adding || chips.length === 0;
  const childrenToAdd = childrenBoards.filter((child) => addable.includes(child));

  const change = (next: SessionAccess) => {
    if (confirmation.busy) return;
    void confirmation.request({ kind: "project-default-access", id: project.id, access: next }, "change default access", async () => {
      const outcome = await setProjectDefaultAccess(project.id, next);
      confirmation.report(`Updated default access for ${project.name}`, outcome);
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
    <View style={{ gap: 6 }}>
      <Label theme={theme}>Default access</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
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
      {choice === "all" ? <Text style={muted}>Sessions in {project.name} reach every project by default.</Text> : null}
      {choice === "selected" ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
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
            <Text style={muted}>{chips.length === 0 ? "There is no other project to add." : "Every other project is added."}</Text>
          ) : showPicker ? (
            <View style={{ gap: 4 }}>
              <Text style={muted}>{`Choose which other projects agents in ${project.name} can access by default.`}</Text>
              {parents.length || childrenBoards.length ? (
                <Text style={muted}>Moving projects in Better Projects won’t change access.</Text>
              ) : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {childrenToAdd.length > 1 ? (
                  <Chip
                    theme={theme}
                    icon="Plus"
                    label={`Add direct children (${childrenToAdd.length})`}
                    onPress={() => change(childrenToAdd.reduce((access, child) => withAdded(access, child.id), project.defaultAccess))}
                  />
                ) : null}
                {addable.map((target) => (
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
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const counts = onBoard + archived === 0 ? "No items" : `${plural(onBoard, "item")} on its board · ${archived} archived`;
  const folders = project.links.map((link) => link.rootPath ?? link.name ?? "a folder Paseo no longer lists");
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
    <View style={{ gap: 8, padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Archive" size={14} color={colors.foregroundMuted} />
          <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foregroundMuted, flexShrink: 1 }}>{project.name}</Text>
          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foregroundMuted }}>{project.key}</Text>
        </View>
        <Text style={muted}>{`Archived ${project.archivedAt?.slice(0, 10) ?? ""} · ${counts}`}</Text>
        <Text style={muted}>
          {folders.length === 0 ? "No folder linked." : `Linked folders, whose sessions have no project now: ${folders.join(", ")}`}
        </Text>
        {defaultSummary ? <Text style={muted}>{`Default access (restores with project): ${defaultSummary}.`}</Text> : null}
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
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{label}</Text>
        <TextInput
          autoFocus
          value={text}
          onChangeText={(value) => setText(asKey ? value.toUpperCase() : value)}
          onSubmitEditing={submit}
          autoCapitalize={asKey ? "characters" : "sentences"}
          maxLength={asKey ? 10 : undefined}
          style={[inputStyle(theme), asKey ? { width: 110 } : { flexGrow: 1, flexBasis: 160 }, { paddingVertical: 5 }]}
        />
        <Button theme={theme} kind="primary" icon="Check" label="Save" disabled={saving || !text.trim() || why !== null} onPress={submit} />
        <Button theme={theme} label="Cancel" onPress={onClose} />
      </View>
      {why ? <Text style={{ fontSize: 12, color: colors.statusDanger }}>{why}</Text> : null}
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

/**
 * Paseo's projects with their root paths, because two checkouts can share a name. A folder linked
 * to another project says so, also when that project is archived, and picking it moves its link
 * here without asking.
 */
function FolderPicker({ theme, project, projects, tree, paseo, onDone }: PickerProps) {
  const { colors } = theme;
  const confirmation = useReleaseConfirmation();
  const linking = confirmation.busy;
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const rows = paseo.folders ? folderRows(paseo.folders, projects, project.id) : [];
  const matches = new Map(
    rows.flatMap(({ folder }) => {
      const hint = keyHint(tree, folder.id, projects);
      return hint?.owner?.id === project.id ? [[folder.id, hint.key] as const] : [];
    }),
  );
  rows.sort((a, b) => Number(matches.has(b.folder.id)) - Number(matches.has(a.folder.id)));

  const notes = new Map(rows.map((row) => [row.folder.id, moveNote(row)]));

  // The folder's sessions get another own project, which can release items they hold.
  const pick = ({ folder, linkedTo }: FolderRow) => {
    if (linking) return;
    void confirmation.request(
      { kind: "link", id: project.id, paseoProjectId: folder.id },
      linkedTo ? "move the link" : "link",
      async () => {
        const outcome = await linkProject(project.id, folder.id);
        const done = linkedTo
          ? `Moved ${folder.rootPath} from ${linkedTo.name} to ${project.name}`
          : `Linked ${folder.rootPath} to ${project.name}`;
        confirmation.report(done, outcome);
        onDone();
      },
    );
  };

  return (
    <View style={{ gap: 8 }}>
      <Text style={muted}>
        Paseo's projects by root path. A folder has one project: picking one that is linked elsewhere moves it here.
      </Text>
      {paseo.error ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ fontSize: 12, color: colors.statusDanger, flexShrink: 1 }}>{paseo.error}</Text>
          <Button theme={theme} icon="RotateCcw" label="Try again" disabled={paseo.loading} onPress={paseo.reload} />
        </View>
      ) : null}
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
      {paseo.folders === null && paseo.loading ? <Text style={muted}>Reading Paseo's projects…</Text> : null}
      {paseo.folders !== null && rows.length === 0 ? (
        <Text style={muted}>
          {paseo.folders.length === 0 ? "Paseo has no projects to link." : `Every folder in Paseo is linked to ${project.name} already.`}
        </Text>
      ) : null}
      {rows.map((row) => (
        <Pressable
          key={row.folder.id}
          accessibilityRole="button"
          accessibilityLabel={`Link ${row.folder.rootPath}`}
          disabled={linking}
          onPress={() => pick(row)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingVertical: 9,
            paddingHorizontal: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
            opacity: linking ? 0.5 : 1,
          })}
        >
          <Icon name="Folder" size={14} color={colors.foregroundMuted} />
          <View style={{ flex: 1, gap: 1 }}>
            <Text style={{ fontSize: 14, color: colors.foreground }}>{row.folder.name}</Text>
            {matches.has(row.folder.id) ? (
              <Text style={{ fontSize: 12, color: colors.accent }}>{`Matches Better Projects ${matches.get(row.folder.id)}`}</Text>
            ) : null}
            <Text style={muted}>{row.folder.rootPath}</Text>
            {notes.get(row.folder.id) ? (
              <Text style={{ fontSize: 12, color: colors.statusWarning }}>{notes.get(row.folder.id)}</Text>
            ) : null}
          </View>
        </Pressable>
      ))}
    </View>
  );
}
