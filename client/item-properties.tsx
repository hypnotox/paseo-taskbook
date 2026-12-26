import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { activeProjects, type Project, type TaskProjectId } from "../shared/projects";
import { type ItemStatus, KIND_LABEL, type Kind, type Task } from "../shared/tasks";
import { epicChoices } from "./epic-choices";
import { ChoiceSearch, ProjectChoices } from "./project-forms";
import { StatusDropdown } from "./status-dropdown";
import { Chip, type Theme } from "./ui";

interface Properties {
  theme: Theme;
  projects: readonly Project[];
  items: readonly Task[];
  selfId: number | null;
  kind: Kind;
  status: ItemStatus;
  projectId: TaskProjectId;
  parentId: number | null;
  onKind(kind: Kind): void;
  onProject(id: TaskProjectId): void;
  onParent(id: number | null): void;
  onStatus(status: ItemStatus): void;
}

type Picker = "Type" | "Board" | "Epic";

/** Only one list expands under the properties. All changes here belong to the draft. */
export function ItemProperties(props: Properties) {
  const { theme, projects, items, selfId, kind, status, projectId, parentId } = props;
  const { colors } = theme;
  const [open, setOpen] = useState<Picker | null>(null);
  const project = projects.find((p) => p.id === projectId);
  const epic = parentId === null ? null : items.find((item) => item.id === parentId);
  const field = (name: Picker, icon: string, value: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${name}: ${value}`}
      accessibilityState={{ expanded: open === name }}
      onPress={() => setOpen(open === name ? null : name)}
      style={{ minHeight: 44, maxWidth: "100%", justifyContent: "center" }}
    >
      {({ pressed }) => (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: open === name ? colors.accent : colors.border,
            backgroundColor: pressed || open === name ? colors.surface2 : colors.surface0,
          }}
        >
          <Icon name={icon} size={14} color={colors.foregroundMuted} />
          <Text style={{ fontSize: 13, flexShrink: 1, color: colors.foreground }} numberOfLines={1}>
            {value}
          </Text>
          <Icon name={open === name ? "ChevronUp" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
        </View>
      )}
    </Pressable>
  );
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 6 }}>
        {kind !== "note" ? field("Type", kind === "task" ? "SquareCheckBig" : "Layers", KIND_LABEL[kind]) : null}
        <StatusDropdown theme={theme} items={[{ kind, status }]} status={status} onMove={props.onStatus} />
        {field("Board", "Folder", project?.name ?? "Unknown board")}
        {kind === "task"
          ? field("Epic", "Layers", epic ? `${epic.key} · ${epic.title}` : parentId === null ? "No epic" : "Unknown epic")
          : null}
      </View>
      {open ? (
        <View style={{ padding: 10, borderWidth: 1, borderRadius: 10, borderColor: colors.border, gap: 6 }}>
          {open === "Type" ? (
            <View style={{ flexDirection: "row", gap: 8 }}>
              {(["task", "epic"] as const).map((value) => (
                <Chip
                  key={value}
                  theme={theme}
                  label={KIND_LABEL[value]}
                  selected={kind === value}
                  onPress={() => {
                    props.onKind(value);
                    setOpen(null);
                  }}
                />
              ))}
            </View>
          ) : open === "Board" ? (
            <ProjectChoices
              theme={theme}
              projects={activeProjects(projects)}
              selected={projectId}
              onPick={(id) => {
                props.onProject(id);
                setOpen(null);
              }}
            />
          ) : (
            <EpicChoices
              projects={projects}
              theme={theme}
              items={items}
              selfId={selfId}
              projectId={projectId}
              parentId={parentId}
              onParent={(id) => {
                props.onParent(id);
                setOpen(null);
              }}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function EpicChoices({
  projects,
  theme,
  items,
  selfId,
  projectId,
  parentId,
  onParent,
}: Pick<Properties, "projects" | "theme" | "items" | "selfId" | "projectId" | "parentId" | "onParent">) {
  const [query, setQuery] = useState("");
  const epics = epicChoices(projects, items, projectId, selfId, parentId, query);
  return (
    <>
      <ChoiceSearch theme={theme} count={epics.length} query={query} onChange={setQuery} placeholder="Search epics" />
      {!query.trim() ? (
        <View style={{ alignItems: "flex-start" }}>
          <Chip theme={theme} label="No epic" selected={parentId === null} onPress={() => onParent(null)} />
        </View>
      ) : null}
      {epics.length === 0 ? (
        <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted }}>
          {query.trim() ? "No matching epics." : "No open epics available."}
        </Text>
      ) : null}
      {epics.map((epic) => (
        <Pressable
          key={epic.id}
          accessibilityRole="button"
          accessibilityState={{ selected: parentId === epic.id }}
          onPress={() => onParent(epic.id)}
          style={({ pressed }) => ({
            minHeight: 44,
            padding: 10,
            borderRadius: 8,
            justifyContent: "center",
            backgroundColor: pressed || parentId === epic.id ? theme.colors.surface2 : "transparent",
          })}
        >
          <Text style={{ fontSize: 14, color: theme.colors.foreground }}>{`${epic.key} · ${epic.title}`}</Text>
        </Pressable>
      ))}
    </>
  );
}
