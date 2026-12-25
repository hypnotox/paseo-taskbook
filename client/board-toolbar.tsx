import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Project, TaskProjectId } from "../shared/projects";
import { ProjectChoices } from "./project-forms";
import { Button, inputStyle, type Theme } from "./ui";

const TABS = [
  ["tasks", "Tasks"],
  ["notes", "Notes"],
  ["archived", "Archived"],
  ["projects", "Projects"],
] as const;
export type BoardView = (typeof TABS)[number][0];
const CREATE_LABEL = { tasks: "New task", notes: "New note", projects: "New project" };

interface ToolbarProps {
  theme: Theme;
  view: BoardView;
  onView(view: BoardView): void;
  onNew(): void;
  query: string;
  onQuery(query: string): void;
  notes: number;
  projects: readonly Project[];
  selected: Project | null;
  onSelect(project: TaskProjectId | null): void;
  byEpic: boolean;
  toggleGrouping(): void;
  descendants: number;
  combined: boolean;
  toggleCombined(): void;
  compact: boolean;
}

export function BoardToolbar(props: ToolbarProps) {
  const { theme, view, query, compact } = props;
  const { colors } = theme;
  const create =
    view === "archived" ? null : <Button theme={theme} icon="Plus" kind="primary" label={CREATE_LABEL[view]} onPress={props.onNew} />;
  const tabs = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: compact ? "space-between" : "flex-start",
        gap: compact ? 0 : 20,
        flex: 1,
      }}
    >
      {TABS.map(([id, label]) => {
        const selected = id === view;
        return (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => props.onView(id)}
            style={({ pressed }) => ({
              minHeight: 46,
              justifyContent: "center",
              paddingHorizontal: compact ? 2 : 6,
              borderBottomWidth: 2,
              borderBottomColor: selected ? colors.accent : "transparent",
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Text
              style={{ fontWeight: selected ? "700" : "500", fontSize: 14, color: selected ? colors.foreground : colors.foregroundMuted }}
            >
              {id === "notes" && props.notes ? `Notes ${props.notes}` : label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
  const scope = view === "projects" ? null : <ProjectFilter {...props} />;
  const searchLabel = `Search ${view === "archived" ? "archive" : view}`;
  return (
    <View style={{ gap: 10, paddingBottom: 12, borderBottomWidth: 1, borderColor: colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {tabs}
        {compact ? null : create}
      </View>
      {compact && scope ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {scope}
          {create}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {!compact ? scope : null}
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            paddingLeft: 10,
            gap: 5,
          }}
        >
          <View style={{ width: 16 }}>
            <Icon name="Search" size={16} color={colors.foregroundMuted} />
          </View>
          <TextInput
            value={query}
            accessibilityLabel={searchLabel}
            onChangeText={props.onQuery}
            autoCorrect={false}
            autoCapitalize="none"
            placeholder={searchLabel}
            placeholderTextColor={colors.foregroundMuted}
            style={[inputStyle(theme), { borderWidth: 0, minWidth: 0, flex: 1, paddingHorizontal: 5 }]}
          />
          {query ? (
            <Pressable
              accessibilityLabel="Clear search"
              accessibilityRole="button"
              onPress={() => props.onQuery("")}
              style={{ width: 40, minHeight: 40, justifyContent: "center", alignItems: "center" }}
            >
              <Icon name="X" color={colors.foregroundMuted} size={16} />
            </Pressable>
          ) : null}
        </View>
        {view === "tasks" ? (
          <Button
            theme={theme}
            icon={props.byEpic ? "Layers" : "ListFilter"}
            label={props.byEpic ? "By epic" : "By status"}
            onPress={props.toggleGrouping}
          />
        ) : null}
        {compact && !scope ? create : null}
      </View>
      {props.descendants > 0 && (view === "tasks" || view === "notes") ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: props.combined }}
          onPress={props.toggleCombined}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}
        >
          <Icon
            name={props.combined ? "SquareCheckBig" : "Square"}
            size={16}
            color={props.combined ? colors.accent : colors.foregroundMuted}
          />
          <Text style={{ fontSize: 14, color: colors.foreground }}>{`Include descendants (${props.descendants})`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ProjectFilter({ theme, selected, projects, onSelect, compact }: ToolbarProps) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const choose = (project: TaskProjectId | null) => {
    onSelect(project);
    setOpen(false);
  };
  return (
    <View style={compact ? { flex: 1 } : { maxWidth: "38%" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Filter by project, ${selected?.name ?? "All projects"}`}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          setOpen(true);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: 42,
          gap: 8,
          paddingHorizontal: 10,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 8,
        })}
      >
        <Icon name="Folder" size={16} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14, fontWeight: "600", color: colors.foreground }}>
          {selected?.name ?? "All projects"}
        </Text>
        <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Modal title="Filter by project" open={open} onOpenChange={setOpen}>
        <Modal.Content contentContainerStyle={{ gap: 4, padding: 16 }}>
          {open ? (
            <ProjectChoices theme={theme} projects={projects} selected={selected?.id} onPick={choose} onAll={() => choose(null)} />
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
