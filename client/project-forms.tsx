import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { useState } from "react";
import { Text, View } from "react-native";
import { activeProjects, nameProblem, type PaseoProject, type PaseoProjectId, type Project } from "../shared/projects";
import { cleanKey, formatKey } from "../shared/tasks";
import { type KeyHint, keyHint, projectKeyInput, useBetterProjects } from "./better-projects";
import { suggestedKey } from "./projects";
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
  const muted = { fontSize: 12, color: colors.foregroundMuted };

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
    <View style={{ gap: 12 }}>
      {source ? <Text style={muted}>{`Link to ${source.folder.rootPath}`}</Text> : null}
      <View>
        <Label theme={theme}>Project name</Label>
        <TextInput
          autoFocus
          value={name}
          onChangeText={setName}
          onSubmitEditing={create}
          placeholder="Such as Web shop"
          placeholderTextColor={colors.foregroundMuted}
          returnKeyType="done"
          style={inputStyle(theme)}
        />
        {problem ? <Text style={{ fontSize: 12, color: colors.statusDanger, marginTop: 6 }}>{problem}</Text> : null}
      </View>
      <View>
        <Label theme={theme}>{hint && !hint.owner && !typedKey?.trim() ? "Key from Better Projects" : "Key"}</Label>
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <TextInput
            value={typedKey ?? suggestion}
            onChangeText={(value) => setTypedKey(value.toUpperCase())}
            onSubmitEditing={create}
            placeholder={suggestion || "KEY"}
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="characters"
            maxLength={10}
            style={[inputStyle(theme), { width: 110 }]}
          />
          <Text style={[muted, { flex: 1 }]}>
            {key
              ? `Items are numbered ${formatKey(key, "task", 1)}, notes ${formatKey(key, "note", 1)}.`
              : "1 to 10 letters and digits, starting with a letter."}
          </Text>
        </View>
        {hint?.owner ? (
          <Text
            style={muted}
          >{`Better Projects uses ${hint.key}. Taskbook reserves it for ${hint.owner.name}${hint.owner.archivedAt ? " (archived)" : ""}.`}</Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button
          theme={theme}
          kind="primary"
          icon="Plus"
          label={paseoProjectId ? "Create and link" : "Create project"}
          disabled={saving || !name.trim() || problem !== null}
          onPress={create}
        />
        {onCancel ? <Button theme={theme} label="Cancel" onPress={onCancel} /> : null}
      </View>
      {!chosen && !name && !typedKey && sources.length ? (
        <View>
          <Label theme={theme}>Or start from Better Projects</Label>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {sources.map(({ folder, hint }) => (
              <Chip
                key={folder.id}
                theme={theme}
                icon="Link"
                label={`${folder.name} · ${hint.key}`}
                onPress={() => {
                  setChosen(folder.id);
                  setName(folder.name);
                }}
              />
            ))}
          </View>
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
  const hint = keyHint(useBetterProjects(hostId), folder.paseoProjectId, projects);
  const match = hint?.owner?.archivedAt === null ? hint.owner : null;
  // Beside Restore, the new-project form opens only when asked for.
  const [creating, setCreating] = useState(choices.length === 0 && folder.archived === null);
  const confirmation = useReleaseConfirmation(JSON.stringify({ paseoProjectId: folder.paseoProjectId, creating }));
  const [restoring, setRestoring] = useState(false);
  const muted = { fontSize: 12, color: colors.foregroundMuted };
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
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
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
            <View style={{ gap: 6, marginBottom: 10 }}>
              <Label theme={theme}>{`Matches Better Projects ${hint.key}${match.key !== hint.key ? " (former key)" : ""}`}</Label>
              <View style={{ flexDirection: "row" }}>
                <Chip theme={theme} icon="Link" label={`Link to ${match.name} · ${match.key}`} onPress={() => link(match)} />
              </View>
            </View>
          ) : null}
          {choices.length > (match ? 1 : 0) ? <Label theme={theme}>{match ? "Other projects" : "Project for this folder"}</Label> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {choices
              .filter((project) => project.id !== match?.id)
              .map((project) => (
                <Chip
                  key={project.id}
                  theme={theme}
                  icon="Folder"
                  label={`${project.name} · ${project.key}`}
                  onPress={() => link(project)}
                />
              ))}
          </View>
          <ReleaseConfirm theme={theme} confirmation={confirmation} />
        </View>
      )}
    </View>
  );
}
