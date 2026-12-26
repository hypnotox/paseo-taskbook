import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { effectiveAccess, type Project } from "../shared/projects";
import type { AccessRequest } from "../shared/tasks";
import {
  accessRequest,
  accessUntoldText,
  addableProjects,
  addedProjects,
  type DialogSession,
  requestAfterRemove,
  requestOfSessionChoice,
  type SessionAccessChoice,
  sessionAccessChoice,
  showDefaultChoice,
  storedAccessIn,
  withAdded,
} from "./access";
import { ChoiceSearch } from "./project-forms";
import { matchesProject } from "./projects";
import { ReleaseConfirm, useReleaseConfirmation } from "./release-confirm";
import { connected, setSessionAccess, useBoard } from "./store";
import { Chip, type Theme } from "./ui";

const DEFAULT_CHOICE: { choice: SessionAccessChoice; label: string } = { choice: "default", label: "Folder default" };
const OVERRIDE_CHOICES: readonly { choice: SessionAccessChoice; label: string }[] = [
  { choice: "own", label: "Project board only" },
  { choice: "all", label: "All boards" },
  { choice: "selected", label: "Selected" },
];

/** Set the same access as /pboard, confirming any releases before the change. */
export function AccessRow({ theme, session }: { theme: Theme; session: DialogSession }) {
  const own = session.own.kind === "linked" ? session.own.project : null;
  const { colors } = theme;
  const board = useBoard();
  const toast = useToast();
  const ownProjectId = own?.id ?? null;
  const [expanded, setExpanded] = useState(false);
  const stored = storedAccessIn(board.sessionAccess, session.agentId);
  const defaults = effectiveAccess("default", session.own, board.projects);
  const effective = stored === "default" ? defaults : stored;
  const hasDefaultChip = showDefaultChoice(stored, ownProjectId, defaults);
  const revision = JSON.stringify({ agentId: session.agentId, stored, defaults, ownProjectId });
  // Selected without a project yet shows the picker and changes nothing until one is picked;
  // tied to `revision` so external access changes clear it synchronously on render.
  const [selectingAt, setSelectingAt] = useState<string | null>(null);
  const selecting = selectingAt === revision;
  const confirmation = useReleaseConfirmation(revision);
  const choice = sessionAccessChoice(stored, ownProjectId, hasDefaultChip, selecting);
  const choices = hasDefaultChip ? [DEFAULT_CHOICE, ...OVERRIDE_CHOICES] : OVERRIDE_CHOICES;
  const chips = addedProjects(effective, ownProjectId, board.projects);
  const addable = addableProjects(effective, ownProjectId, board.projects);
  const [query, setQuery] = useState("");
  const shown = addable.filter((p) => matchesProject(p, query));
  const muted = { fontSize: 14, color: colors.foregroundMuted };
  const reach = effective.all
    ? "All boards"
    : own && !chips.length
      ? `Project board · ${own.key}`
      : [own?.key, ...chips.map((p) => (p.archivedAt ? `${p.key} (archived)` : p.key))].filter(Boolean).join(", ") || "No boards";
  const summary = stored === "default" && hasDefaultChip ? `Folder default · ${reach}` : reach;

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
    if (picked !== sessionAccessChoice(stored, ownProjectId, hasDefaultChip, false)) change(request);
    else confirmation.cancel();
  };

  return (
    <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => {
          if (expanded) {
            confirmation.cancel();
            setSelectingAt(null);
          }
          setExpanded(!expanded);
        }}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 }}
      >
        <Icon name="Shield" size={16} color={colors.foregroundMuted} />
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>Access</Text>
        <Text style={[muted, { flex: 1 }]} numberOfLines={expanded ? undefined : 2}>
          {summary}
        </Text>
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
      </Pressable>
      {expanded ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {choices.map((entry) => (
              <Chip
                key={entry.choice}
                theme={theme}
                label={entry.choice === "own" && !own ? "No boards" : entry.label}
                selected={choice === entry.choice}
                onPress={() => choose(entry.choice)}
              />
            ))}
          </View>
          {choice === "default" ? <Text style={muted}>Follows this folder’s boards and their default access.</Text> : null}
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
                <Text style={muted}>{chips.length === 0 ? "There is no other board to add." : "Every other board is added."}</Text>
              ) : (
                <View style={{ gap: 4 }}>
                  <Text style={muted}>{own ? `Add a board alongside ${own.name}` : "Add a board"}</Text>
                  <ChoiceSearch theme={theme} count={addable.length} placeholder="Search boards" query={query} onChange={setQuery} />
                  {!shown.length ? <Text style={muted}>No matching boards</Text> : null}
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {shown.map((project) => (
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
        </>
      ) : null}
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
        maxWidth: "100%",
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      {archived ? <Icon name="Archive" size={13} color={colors.foregroundMuted} /> : null}
      <Text style={{ fontSize: 14, flexShrink: 1, color: archived ? colors.foregroundMuted : colors.foreground }}>
        {`${project.name} · ${project.key}${archived ? " · archived" : ""}`}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={removeLabel ?? `Remove ${project.name} from this session's access`}
        style={{ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center" }}
        onPress={onRemove}
      >
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
