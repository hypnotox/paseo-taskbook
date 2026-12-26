import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { activeProjects, nameProblem, type PaseoProject, type PaseoProjectId, type Project, type TaskProjectId } from "../shared/projects";
import { cleanKey, formatKey } from "../shared/tasks";
import { type KeyHint, keyHint, projectKeyInput, useBetterProjects } from "./better-projects";
import { matchesFolder, matchesProject, suggestedKey } from "./projects";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import { createProject, linkProject, restoreProject } from "./store";
import { Button, Chip, inputStyle, Label, type Theme } from "./ui";

/**
 * A Paseo project whose sessions have no task project, as the place that offers linking it knows
 * it: one without a link, or one linked to an archived project.
 */
export interface LinkableFolder {
  paseoProjectId: PaseoProjectId;
  /** Paseo's name for it; empty when the place does not know it. */
  name: string;
  rootPath: string | null;
  /** The archived project the folder is linked to; null for a folder without a link. */
  archived: Project | null;
}

/** Keep the field available to clear a search even if the list shrinks after a refresh. */
export function ChoiceSearch({
  theme,
  count,
  query,
  onChange,
  placeholder,
}: {
  theme: Theme;
  count: number;
  query: string;
  onChange(value: string): void;
  placeholder: string;
}) {
  if (count <= 4 && !query) return null;
  return (
    <TextInput
      value={query}
      onChangeText={onChange}
      placeholder={placeholder}
      accessibilityLabel={placeholder}
      autoCapitalize="none"
      autoCorrect={false}
      placeholderTextColor={theme.colors.foregroundMuted}
      style={inputStyle(theme)}
    />
  );
}

/** Show the path in both pickers, since several checkouts can share a name and a key. */
export function FolderChoice({
  theme,
  folder,
  hint,
  warning,
  disabled,
  onPress,
}: {
  theme: Theme;
  folder: PaseoProject;
  hint?: string | undefined;
  warning?: string | null;
  disabled: boolean;
  onPress(): void;
}) {
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      accessibilityState={{ disabled }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      <Icon name={warning ? "TriangleAlert" : "Folder"} size={16} color={warning ? colors.statusWarning : colors.foregroundMuted} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{folder.name}</Text>
        <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>{folder.rootPath}</Text>
        {hint ? <Text style={{ fontSize: 14, color: colors.accent }}>{hint}</Text> : null}
        {warning ? <Text style={{ fontSize: 14, color: colors.foreground }}>{warning}</Text> : null}
      </View>
    </Pressable>
  );
}

interface NewProjectProps {
  theme: Theme;
  projects: readonly Project[];
  /** The folder the project is created for: its name is suggested, and it is linked in the same step, moving a link it has. */
  folder?: LinkableFolder | undefined;
  hint?: KeyHint | null;
  sources?: readonly { folder: PaseoProject; hint: KeyHint }[];
  onCreated?(project: Project): void;
  onCancel?(): void;
}

/**
 * The form for a new project: a name, and a key suggested from it that the user can change. The
 * store decides what is valid; the name is checked here as well, so a taken one shows while typing.
 */
export function NewProjectForm({
  theme,
  projects,
  folder: fixed,
  hint: fixedHint = null,
  sources = [],
  onCreated,
  onCancel,
}: NewProjectProps) {
  const { colors } = theme;
  const [chosen, setChosen] = useState<PaseoProjectId | null>(null);
  const [query, setQuery] = useState("");
  const shown = sources.filter(({ folder, hint }) => matchesFolder(folder, query, hint.key));
  const source = sources.find((s) => s.folder.id === chosen);
  const paseoProjectId = fixed?.paseoProjectId ?? source?.folder.id;
  const hint = source?.hint ?? fixedHint;
  const [name, setName] = useState(fixed?.name ?? "");
  // The key as the user typed it; null while it follows the name.
  const [typedKey, setTypedKey] = useState<string | null>(null);
  const input = { name, key: projectKeyInput(typedKey, hint), paseoProjectId };
  const confirmation = useReleaseConfirmation(JSON.stringify(input));
  const saving = confirmation.busy;
  const suggestion = projectKeyInput(null, hint) ?? suggestedKey(name, projects);
  const problem =
    chosen && !source
      ? "That folder or key is no longer available. Reopen New project to choose again."
      : name.trim()
        ? nameProblem(
            name,
            projects.map((project) => project.name),
          )
        : null;
  // An emptied key field asks for the suggestion again.
  const key = cleanKey(typedKey?.trim() ? typedKey : suggestion);
  const muted = { fontSize: 14, color: colors.foregroundMuted };

  // Linking the folder gives its sessions another own project, which can release items they hold.
  const create = () => {
    if (saving || !name.trim() || problem) return;
    const commit = async () => {
      const outcome = await createProject(input);
      confirmation.report(
        paseoProjectId ? `Created ${outcome.project.name} and linked this folder` : `Created ${outcome.project.name}`,
        outcome,
      );
      onCreated?.(outcome.project);
    };
    void (paseoProjectId
      ? confirmation.request({ kind: "create", project: input }, "create and link", commit)
      : confirmation.write(commit));
  };

  return (
    <View style={{ gap: 18 }}>
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 210 }}>
            <Label theme={theme}>Project name</Label>
            <TextInput
              autoFocus
              accessibilityLabel="Project name"
              value={name}
              onChangeText={setName}
              onSubmitEditing={create}
              placeholder="Such as Web shop"
              placeholderTextColor={colors.foregroundMuted}
              returnKeyType="done"
              style={inputStyle(theme)}
            />
            {problem ? <Text style={{ fontSize: 14, color: colors.statusDanger, marginTop: 6 }}>{problem}</Text> : null}
          </View>
          <View style={{ width: 156, maxWidth: "100%" }}>
            <Label theme={theme}>{hint && !hint.owner && !typedKey?.trim() ? "Key from Better Projects" : "Key"}</Label>
            <TextInput
              accessibilityLabel="Project key"
              value={typedKey ?? suggestion}
              onChangeText={(value) => setTypedKey(value.toUpperCase())}
              onSubmitEditing={create}
              placeholder={suggestion || "KEY"}
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="characters"
              maxLength={10}
              style={inputStyle(theme)}
            />
          </View>
        </View>
        <Text style={muted}>
          {key
            ? `First item ${formatKey(key, "task", 1)} · First note ${formatKey(key, "note", 1)}`
            : "Keys use 1 to 10 letters and digits, starting with a letter."}
        </Text>
        {hint?.owner ? (
          <Text
            style={muted}
          >{`Better Projects uses ${hint.key}. Taskbook reserves it for ${hint.owner.name}${hint.owner.archivedAt ? " (archived)" : ""}.`}</Text>
        ) : null}
      </View>
      {source ? (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <Icon name="Link" size={16} color={colors.foregroundMuted} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontSize: 14, color: colors.foreground }}>Link this folder on creation</Text>
            <Text style={muted}>{source.folder.rootPath}</Text>
          </View>
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        <Button
          theme={theme}
          kind="primary"
          icon="Plus"
          label={paseoProjectId ? "Create and link" : "Create project"}
          disabled={saving || !name.trim() || problem !== null}
          onPress={create}
        />
        {onCancel ? <Button kind="quiet" theme={theme} label="Cancel" onPress={onCancel} /> : null}
      </View>
      {!chosen && !name && !typedKey && sources.length ? (
        <View style={{ gap: 8 }}>
          <Label theme={theme}>Or start from Better Projects</Label>
          <ChoiceSearch theme={theme} count={sources.length} query={query} onChange={setQuery} placeholder="Search folders or keys" />
          {shown.length === 0 ? <Text style={muted}>No matching folders.</Text> : null}
          {shown.map(({ folder, hint }) => (
            <FolderChoice
              key={folder.id}
              theme={theme}
              folder={folder}
              hint={`Suggested key · ${hint.key}`}
              disabled={saving}
              onPress={() => {
                setChosen(folder.id);
                setName(folder.name);
              }}
            />
          ))}
        </View>
      ) : null}
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
    </View>
  );
}

/**
 * What a folder without a task project offers: linking it to an existing project, or a new project
 * for it, named after the folder and linked in the same step. A folder linked to an archived
 * project names that project and offers Restore first; linking it elsewhere moves its link.
 * Sessions in the folder work on the project from then on, so the place that shows this shows the
 * project's tasks next.
 */
export function LinkFolder({
  theme,
  hostId,
  projects,
  folder,
}: {
  theme: Theme;
  hostId: string;
  projects: readonly Project[];
  folder: LinkableFolder;
}) {
  const { colors } = theme;
  const toast = useToast();
  // An archived project takes no folder; every project still counts for a new one's name and key.
  const choices = activeProjects(projects);
  const [query, setQuery] = useState("");
  const hint = keyHint(useBetterProjects(hostId), folder.paseoProjectId, projects);
  const match = hint?.owner?.archivedAt === null ? hint.owner : null;
  // Beside Restore, the new-project form opens only when asked for.
  const [creating, setCreating] = useState(choices.length === 0 && folder.archived === null);
  const confirmation = useReleaseConfirmation(JSON.stringify({ paseoProjectId: folder.paseoProjectId, creating, query }));
  const others = choices.filter((project) => project.id !== match?.id);
  const shown = others.filter((project) => matchesProject(project, query));
  const [restoring, setRestoring] = useState(false);
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const { archived } = folder;
  const where = folder.rootPath ?? (folder.name || "This folder");

  const restore = (project: Project) => {
    if (restoring) return;
    setRestoring(true);
    restoreProject(project.id)
      .then(() => toast.show(`Restored ${project.name}`, { variant: "success" }))
      .catch((err: unknown) => toast.error(errorMessage(err)))
      .finally(() => setRestoring(false));
  };

  // The folder's sessions get another own project, which can release items they hold.
  const link = (project: Project) => {
    if (confirmation.busy) return;
    void confirmation.request({ kind: "link", id: project.id, paseoProjectId: folder.paseoProjectId }, "link", async () => {
      confirmation.report(`Linked this folder to ${project.name}`, await linkProject(project.id, folder.paseoProjectId));
    });
  };

  return (
    <View style={{ gap: 12 }}>
      <Text style={muted}>
        {archived
          ? `${where} is linked to the archived project ${archived.name}, so its sessions have no task project. Restore ${archived.name}, or link the folder to another project.`
          : `${where} is linked to no task project. Sessions in a linked folder work on that project's board.`}
      </Text>
      {archived ? (
        <View style={{ flexDirection: "row" }}>
          <Button
            theme={theme}
            kind="primary"
            icon="ArchiveRestore"
            label={`Restore ${archived.name}`}
            disabled={restoring}
            onPress={() => restore(archived)}
          />
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Chip
          theme={theme}
          icon="Link"
          label={archived ? "Link to another project" : "Link to project"}
          selected={!creating}
          onPress={() => setCreating(false)}
        />
        <Chip theme={theme} icon="FolderPlus" label="New project" selected={creating} onPress={() => setCreating(true)} />
      </View>
      {creating ? (
        <NewProjectForm theme={theme} projects={projects} folder={folder} hint={hint} />
      ) : choices.length === 0 ? (
        <Text style={muted}>
          {archived ? "There is no other project. Create one with New project." : "There is no project yet. Create one with New project."}
        </Text>
      ) : (
        <View>
          {match && hint ? (
            <View style={{ gap: 8, marginBottom: 10 }}>
              <Label theme={theme}>{`Matches Better Projects ${hint.key}${match.key !== hint.key ? " (former key)" : ""}`}</Label>
              <View style={{ flexDirection: "row" }}>
                <Chip theme={theme} icon="Link" label={`Link to ${match.name} · ${match.key}`} onPress={() => link(match)} />
              </View>
            </View>
          ) : null}
          {others.length ? (
            <View style={{ gap: 8 }}>
              <Label theme={theme}>{match ? "Other projects" : "Project for this folder"}</Label>
              <ChoiceSearch theme={theme} count={others.length} query={query} onChange={setQuery} placeholder="Search projects" />
              {shown.length === 0 ? <Text style={muted}>No matching projects.</Text> : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {shown.map((project) => (
                  <Chip
                    key={project.id}
                    theme={theme}
                    icon="Folder"
                    label={`${project.name} · ${project.key}`}
                    onPress={() => link(project)}
                  />
                ))}
              </View>
            </View>
          ) : null}
          <ReleaseConfirm theme={theme} confirmation={confirmation} />
        </View>
      )}
    </View>
  );
}

/** One picker for filtering the board, choosing where to create, and moving an item. */
export function ProjectChoices({
  theme,
  projects,
  selected,
  onPick,
  onAll,
}: {
  theme: Theme;
  projects: readonly Project[];
  selected?: TaskProjectId | undefined;
  onPick(id: TaskProjectId): void;
  onAll?: () => void;
}) {
  const { colors } = theme;
  const [query, setQuery] = useState("");
  const shown = projects.filter((p) => matchesProject(p, query));
  return (
    <View style={{ gap: 4 }}>
      <ChoiceSearch theme={theme} count={projects.length} query={query} onChange={setQuery} placeholder="Find by name, key or folder" />
      {(onAll ? [null, ...shown] : shown).map((project) => {
        const checked = project?.id === selected;
        return (
          <Pressable
            key={project?.id ?? "all"}
            accessibilityRole="button"
            accessibilityState={{ selected: checked }}
            onPress={() => (project ? onPick(project.id) : onAll?.())}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              minHeight: 44,
              padding: 10,
              borderRadius: 8,
              backgroundColor: checked || pressed ? colors.surface2 : "transparent",
            })}
          >
            <Text style={{ flex: 1, fontSize: 15, color: colors.foreground, fontWeight: checked ? "600" : "400" }}>
              {project?.name ?? "All projects"}
            </Text>
            {project ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{project.key}</Text> : null}
            {checked ? <Icon name="Check" size={16} color={colors.accent} /> : null}
          </Pressable>
        );
      })}
      {!shown.length && query.trim() ? <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>No matching projects</Text> : null}
    </View>
  );
}
