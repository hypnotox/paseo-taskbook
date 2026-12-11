import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Project, SessionAccess } from "../shared/projects";
import type { Assignee } from "../shared/tasks";
import {
  type AccessChoice,
  accessChoice,
  accessIn,
  accessOfChoice,
  accessRequest,
  accessUntoldText,
  addableProjects,
  addedProjects,
  withAdded,
  withoutAdded,
} from "./access";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import { connected, setSessionAccess, useBoard } from "./store";
import { Chip, Label, type Theme } from "./ui";

const CHOICES: readonly { choice: AccessChoice; label: string }[] = [
  { choice: "own", label: "Own project" },
  { choice: "all", label: "All projects" },
  { choice: "selected", label: "Selected" },
];

/**
 * The session's access in its Tasks dialog: its own project only, every project, or its own plus
 * selected projects, shown as chips with a remove action and a picker to add one. A change writes
 * what the matching `/pboard` writes, and tells the agent as `/pboard` does. One that would release
 * items the session holds lists them and asks first.
 */
export function AccessRow({ theme, session, own }: { theme: Theme; session: Assignee; own: Project | null }) {
  const { colors } = theme;
  const board = useBoard();
  const toast = useToast();
  const access = accessIn(board.sessionAccess, session.agentId);
  const ownProjectId = own?.id ?? null;
  // Selected without a project yet shows the picker and changes nothing until one is picked.
  const [selecting, setSelecting] = useState(false);
  const confirmation = useReleaseConfirmation(JSON.stringify({ agentId: session.agentId, access, ownProjectId }));
  const choice = accessChoice(access, ownProjectId, selecting);
  const chips = addedProjects(access, ownProjectId, board.projects);
  const addable = addableProjects(access, ownProjectId, board.projects);
  const muted = { fontSize: 12, color: colors.foregroundMuted };

  const change = (next: SessionAccess) => {
    if (confirmation.busy) return;
    const request = accessRequest(next);
    void confirmation.request({ kind: "access", agentId: session.agentId, access: request }, "change the access", async () => {
      const result = await setSessionAccess(connected(), session.agentId, request);
      if (!result.ok) throw new Error(result.message);
      setSelecting(false);
      if (result.untold !== null) throw new Error(accessUntoldText(result.reach, result.released, result.untold, "Set it again."));
      toast.show(result.released.length > 0 ? `Access changed; released ${result.released.join(", ")}` : "Access changed", {
        variant: "success",
      });
    });
  };

  const choose = (picked: AccessChoice) => {
    const next = accessOfChoice(picked);
    if (next === null) {
      confirmation.cancel();
      return setSelecting(true);
    }
    setSelecting(false);
    if (picked !== accessChoice(access, ownProjectId, false)) change(next);
    else confirmation.cancel();
  };

  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme}>Access</Label>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {CHOICES.map((entry) => (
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
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {chips.map((project) => (
              <AddedChip
                key={project.id}
                theme={theme}
                project={project}
                onRemove={() => change(withoutAdded(access, project.id, ownProjectId))}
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
                    onPress={() => change(withAdded(access, project.id))}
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
function AddedChip({ theme, project, onRemove }: { theme: Theme; project: Project; onRemove(): void }) {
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
      <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${project.name} from this session's access`} onPress={onRemove}>
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
