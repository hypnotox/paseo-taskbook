import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Project } from "../shared/projects";
import type { AccessRequest, Assignee } from "../shared/tasks";
import {
  accessRequest,
  accessUntoldText,
  addableProjects,
  addedProjects,
  effectiveAccessIn,
  projectDefaultSummary,
  requestAfterRemove,
  requestOfSessionChoice,
  type SessionAccessChoice,
  sessionAccessChoice,
  showDefaultChoice,
  storedAccessIn,
  withAdded,
} from "./access";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import { connected, setSessionAccess, useBoard } from "./store";
import { Chip, Label, type Theme } from "./ui";

const DEFAULT_CHOICE: { choice: SessionAccessChoice; label: string } = { choice: "default", label: "Project default" };
const OVERRIDE_CHOICES: readonly { choice: SessionAccessChoice; label: string }[] = [
  { choice: "own", label: "Own project" },
  { choice: "all", label: "All projects" },
  { choice: "selected", label: "Selected" },
];

/**
 * The session's access in its Tasks dialog: its own project's default (when that project has a
 * widened default or the session is explicitly pinned to own-only), its own project only, every
 * project, or its own plus selected projects, shown as chips with a remove action and a picker to
 * add one. A change writes what the matching `/pboard` writes, and tells the agent as `/pboard`
 * does. One that would release items the session holds lists them and asks first.
 */
export function AccessRow({ theme, session, own }: { theme: Theme; session: Assignee; own: Project | null }) {
  const { colors } = theme;
  const board = useBoard();
  const toast = useToast();
  const ownProjectId = own?.id ?? null;
  const stored = storedAccessIn(board.sessionAccess, session.agentId);
  const effective = effectiveAccessIn(board.sessionAccess, session.agentId, ownProjectId, board.projects);
  const hasDefaultChip = showDefaultChoice(stored, own);
  const revision = JSON.stringify({ agentId: session.agentId, stored, effective, ownProjectId });
  // Selected without a project yet shows the picker and changes nothing until one is picked;
  // tied to `revision` so external access changes clear it synchronously on render.
  const [selectingAt, setSelectingAt] = useState<string | null>(null);
  const selecting = selectingAt === revision;
  const confirmation = useReleaseConfirmation(revision);
  const choice = sessionAccessChoice(stored, own, selecting);
  const choices = hasDefaultChip ? [DEFAULT_CHOICE, ...OVERRIDE_CHOICES] : OVERRIDE_CHOICES;
  const chips = addedProjects(effective, ownProjectId, board.projects);
  const addable = addableProjects(effective, ownProjectId, board.projects);
  const defaultSummary = own ? projectDefaultSummary(own, board.projects) : null;
  const muted = { fontSize: 12, color: colors.foregroundMuted };

  const change = (request: AccessRequest) => {
    if (confirmation.busy) return;
    void confirmation.request({ kind: "access", agentId: session.agentId, access: request }, "change the access", async () => {
      const result = await setSessionAccess(connected(), session.agentId, request);
      if (!result.ok) throw new Error(result.message);
      setSelectingAt(null);
      if (result.untold !== null) throw new Error(accessUntoldText(result.reach, result.released, result.untold, "Set it again."));
      toast.show(result.released.length > 0 ? `Access changed; released ${result.released.join(", ")}` : "Access changed", {
        variant: "success",
      });
    });
  };

  const choose = (picked: SessionAccessChoice) => {
    if (confirmation.busy) return;
    const request = requestOfSessionChoice(picked, hasDefaultChip);
    if (request === null) {
      confirmation.cancel();
      return setSelectingAt(revision);
    }
    setSelectingAt(null);
    if (picked !== sessionAccessChoice(stored, own, false)) change(request);
    else confirmation.cancel();
  };

  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme}>Access</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {choices.map((entry) => (
          <Chip
            key={entry.choice}
            theme={theme}
            label={entry.label}
            selected={choice === entry.choice}
            onPress={() => choose(entry.choice)}
          />
        ))}
      </View>
      {choice === "default" && own ? (
        <Text style={muted}>
          {defaultSummary ? `${own.name}'s default: ${defaultSummary}.` : `${own.name}'s default: ${own.name} only.`}
        </Text>
      ) : null}
      {choice === "selected" ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {chips.map((project) => (
              <AddedChip
                key={project.id}
                theme={theme}
                project={project}
                onRemove={() => change(requestAfterRemove(effective, project.id, ownProjectId, hasDefaultChip))}
              />
            ))}
          </View>
          {addable.length === 0 ? (
            <Text style={muted}>{chips.length === 0 ? "There is no other project to add." : "Every other project is added."}</Text>
          ) : (
            <View style={{ gap: 4 }}>
              <Text style={muted}>{own ? `Add a project besides ${own.name}:` : "Add a project:"}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {addable.map((project) => (
                  <Chip
                    key={project.id}
                    theme={theme}
                    icon="Plus"
                    label={`${project.name} · ${project.key}`}
                    onPress={() => change(accessRequest(withAdded(effective, project.id)))}
                  />
                ))}
              </View>
            </View>
          )}
        </View>
      ) : null}
      <ReleaseConfirm theme={theme} confirmation={confirmation} />
    </View>
  );
}

/** An added project with its remove action; an archived one stays in the access and says so. */
export function AddedChip({
  theme,
  project,
  removeLabel,
  onRemove,
}: {
  theme: Theme;
  project: Project;
  removeLabel?: string;
  onRemove(): void;
}) {
  const { colors } = theme;
  const archived = project.archivedAt !== null;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 10,
        paddingRight: 6,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      {archived ? <Icon name="Archive" size={13} color={colors.foregroundMuted} /> : null}
      <Text style={{ fontSize: 13, color: archived ? colors.foregroundMuted : colors.foreground }}>
        {`${project.name} · ${project.key}${archived ? " · archived" : ""}`}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={removeLabel ?? `Remove ${project.name} from this session's access`}
        onPress={onRemove}
      >
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
