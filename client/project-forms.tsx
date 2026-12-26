import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { nameProblem, type PaseoProject, type PaseoProjectId, type Project, type TaskProjectId } from "../shared/projects";
import { cleanKey, formatKey } from "../shared/tasks";
import { type KeyHint, keyHint, projectKeyInput, useBetterProjects } from "./better-projects";
import { linkableMetaBoards, matchesFolder, matchesProject, suggestedKey } from "./projects";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import { createProject, linkProject, restoreProject } from "./store";
import { Button, Chip, inputStyle, Label, type Theme } from "./ui";

/**
 * A Paseo folder with no active project board. It may already have linked meta boards.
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
  disabled,
  onPress,
}: {
  theme: Theme;
  folder: PaseoProject;
  hint?: string | undefined;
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
      <Icon name="Folder" size={16} color={colors.foregroundMuted} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{folder.name}</Text>
        <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>{folder.rootPath}</Text>
        {hint ? <Text style={{ fontSize: 14, color: colors.accent }}>{hint}</Text> : null}
      </View>
    </Pressable>
  );
}

interface NewProjectProps {
  theme: Theme;
  projects: readonly Project[];
  /** The pill and New workspace create and link a board to this folder in one step. */
  folder?: LinkableFolder | undefined;
  hint?: KeyHint | null;
  sources?: readonly { folder: PaseoProject; hint: KeyHint | null }[] | undefined;
  onCreated?: ((project: Project) => void) | undefined;
  onCancel?(): void;
}

/** Choose a board type and resolve its folder before accepting any board details. */
export function NewProjectForm({ theme, projects, folder, hint = null, sources, onCreated, onCancel }: NewProjectProps) {
  const [kind, setKind] = useState<Project["kind"]>("project");
  const [chosen, setChosen] = useState<PaseoProjectId | null>(null);
  const [query, setQuery] = useState("");
  const type = folder?.archived ? "meta" : kind;
  const source = type === "project" ? sources?.find((s) => s.folder.id === chosen) : undefined;
  const shown = sources?.filter(({ folder, hint }) => matchesFolder(folder, query, hint?.key)) ?? [];
  const paseoProjectId = folder?.paseoProjectId ?? source?.folder.id;
  const muted = { fontSize: 14, color: theme.colors.foregroundMuted };

  return (
    <View style={{ gap: 12 }}>
      {folder?.archived ? (
        <Label theme={theme}>New meta board</Label>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Chip theme={theme} label="Project board" selected={type === "project"} onPress={() => setKind("project")} />
          <Chip theme={theme} label="Meta board" selected={type === "meta"} onPress={() => setKind("meta")} />
        </View>
      )}
      {type === "project" && !paseoProjectId ? (
        <View style={{ gap: 8 }}>
          <Text style={muted}>Choose one Paseo folder without a project board. Archived boards keep their folders.</Text>
          <ChoiceSearch theme={theme} count={sources?.length ?? 0} query={query} onChange={setQuery} placeholder="Search folders or keys" />
          {sources && shown.length === 0 ? (
            <Text style={muted}>{sources.length ? "No matching folders." : "No available folders."}</Text>
          ) : null}
          {shown.map(({ folder, hint }) => (
            <FolderChoice
              key={folder.id}
              theme={theme}
              folder={folder}
              hint={hint && !hint.owner ? `Suggested key · ${hint.key}` : undefined}
              disabled={false}
              onPress={() => setChosen(folder.id)}
            />
          ))}
          {onCancel ? <Button theme={theme} label="Cancel" onPress={onCancel} /> : null}
        </View>
      ) : (
        <>
          {source ? (
            <View style={{ gap: 8 }}>
              <Text style={muted}>{source.folder.rootPath}</Text>
              <Button theme={theme} label="Choose another folder" onPress={() => setChosen(null)} />
            </View>
          ) : null}
          <Text style={muted}>
            {type === "project"
              ? "This board belongs to one folder. You can replace the folder in Manage."
              : folder
                ? "This folder joins the meta board. You can link other folders in Manage."
                : "Start with no folders. Link any number of folders in Manage."}
          </Text>
          <BoardDetails
            key={`${type}:${paseoProjectId ?? ""}`}
            theme={theme}
            projects={projects}
            kind={type}
            initialName={folder?.name ?? source?.folder.name ?? ""}
            paseoProjectId={paseoProjectId}
            hint={source?.hint ?? hint}
            onCreated={onCreated}
            onCancel={onCancel}
          />
        </>
      )}
    </View>
  );
}

function BoardDetails({
  theme,
  projects,
  kind,
  initialName,
  paseoProjectId,
  hint,
  onCreated,
  onCancel,
}: {
  theme: Theme;
  projects: readonly Project[];
  kind: Project["kind"];
  initialName: string;
  paseoProjectId: PaseoProjectId | undefined;
  hint: KeyHint | null;
  onCreated: NewProjectProps["onCreated"];
  onCancel: NewProjectProps["onCancel"];
}) {
  const { colors } = theme;
  const [name, setName] = useState(initialName);
  // The key as the user typed it; null while it follows the name.
  const [typedKey, setTypedKey] = useState<string | null>(null);
  const input = { kind, name, key: projectKeyInput(typedKey, hint), paseoProjectId };
  const confirmation = useReleaseConfirmation(JSON.stringify(input));
  const saving = confirmation.busy;
  const suggestion = projectKeyInput(null, hint) ?? suggestedKey(name, projects);
  const problem = name.trim()
    ? nameProblem(
        name,
        projects.map((project) => project.name),
      )
    : null;
  // An emptied key field asks for the suggestion again.
  const key = cleanKey(typedKey?.trim() ? typedKey : suggestion);
  const muted = { fontSize: 14, color: colors.foregroundMuted };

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
            <Label theme={theme}>Board name</Label>
            <TextInput
              autoFocus
              accessibilityLabel="Board name"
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
              accessibilityLabel="Board key"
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
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        <Button
          theme={theme}
          kind="primary"
          icon="Plus"
          label={paseoProjectId ? "Create and link" : "Create meta board"}
          disabled={saving || !name.trim() || problem !== null}
          onPress={create}
        />
        {onCancel ? <Button kind="quiet" theme={theme} label="Cancel" onPress={onCancel} /> : null}
      </View>
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
    </View>
  );
}

/** Offer a project board or an additional meta board in a folder without an active project board. */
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
  const choices = linkableMetaBoards(projects, folder.paseoProjectId);
  const [query, setQuery] = useState("");
  const hint = keyHint(useBetterProjects(hostId), folder.paseoProjectId, projects);
  const match = choices.find((board) => board.id === hint?.owner?.id);
  const [creating, setCreating] = useState(projects.length === 0);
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
          ? `${where} belongs to the archived project board ${archived.name}. You can still link meta boards.`
          : `${where} has no project board. Sessions here can use each linked board and the extra access it grants by default.`}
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
        {choices.length > 0 ? (
          <Chip theme={theme} icon="Link" label="Link meta board" selected={!creating} onPress={() => setCreating(false)} />
        ) : null}
        <Chip theme={theme} icon="FolderPlus" label="New board" selected={creating} onPress={() => setCreating(true)} />
      </View>
      {creating ? (
        <NewProjectForm
          theme={theme}
          projects={projects}
          folder={folder}
          hint={hint}
          onCreated={() => setCreating(false)}
          onCancel={() => setCreating(false)}
        />
      ) : choices.length > 0 ? (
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
              <Label theme={theme}>{match ? "Other meta boards" : "Meta boards"}</Label>
              <ChoiceSearch theme={theme} count={others.length} query={query} onChange={setQuery} placeholder="Search meta boards" />
              {shown.length === 0 ? <Text style={muted}>No matching meta boards.</Text> : null}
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
      ) : null}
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
              {project?.name ?? "All boards"}
            </Text>
            {project ? (
              <Text
                style={{ fontSize: 12, color: colors.foregroundMuted }}
              >{`${project.kind === "meta" ? "Meta" : "Project"} · ${project.key}`}</Text>
            ) : null}
            {checked ? <Icon name="Check" size={16} color={colors.accent} /> : null}
          </Pressable>
        );
      })}
      {!shown.length && query.trim() ? <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>No matching boards</Text> : null}
    </View>
  );
}
