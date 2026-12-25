import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { type ItemStatus, STATUS_LABEL } from "../shared/tasks";

export type Theme = PluginTheme;

/**
 * One hue per status, distinct on light and dark themes: slate, amber, blue, violet, green, red. The
 * theme's accent is not used, because it can be green like Done. Notes reuse them by meaning: an
 * open note is teal, processed is green like Done, discarded slate like Backlog.
 */
const STATUS_COLORS: Record<ItemStatus, string> = {
  backlog: "#8A93A6",
  todo: "#E5A00D",
  in_progress: "#4C8DF6",
  review: "#A56EE8",
  done: "#2FB36B",
  cancelled: "#D9534F",
  open: "#1FA9A0",
  processed: "#2FB36B",
  discarded: "#8A93A6",
};

export function statusColor(_theme: Theme, status: ItemStatus): string {
  return STATUS_COLORS[status];
}

/** Hex colour with an alpha byte, for status tints. */
export const tint = (hex: string, alpha: string) => `${hex}${alpha}`;

/** A status as a tinted pill; the selected one is stronger and outlined in its colour. */
export function StatusChip(props: { theme: Theme; status: ItemStatus; selected?: boolean; label?: string; onPress(): void }) {
  const { theme, status, selected } = props;
  const color = statusColor(theme, status);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label ?? STATUS_LABEL[status]}
      accessibilityState={{ selected: !!selected }}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 8,
        minHeight: 36,
        maxWidth: "100%",
        borderWidth: 1,
        borderColor: selected ? color : "transparent",
        backgroundColor: tint(color, selected || pressed ? "40" : "1A"),
      })}
    >
      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
      <Text style={{ fontSize: 12, color: theme.colors.foreground }}>{STATUS_LABEL[status]}</Text>
    </Pressable>
  );
}

/** A small toggle for filters and choices. */
export function Chip(props: { theme: Theme; label: string; selected?: boolean; dot?: string; icon?: string; onPress(): void }) {
  const { colors } = props.theme;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: !!props.selected }}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        minHeight: 36,
        maxWidth: "100%",
        borderWidth: 1,
        borderColor: props.selected ? colors.accent : colors.border,
        backgroundColor: props.selected ? colors.accent : pressed ? colors.surface2 : colors.surface1,
      })}
    >
      {props.dot ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: props.dot }} /> : null}
      {props.icon ? <Icon name={props.icon} size={13} color={props.selected ? colors.accentForeground : colors.foregroundMuted} /> : null}
      <Text style={{ flexShrink: 1, fontSize: 13, color: props.selected ? colors.accentForeground : colors.foreground }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function Button(props: {
  theme: Theme;
  label: string;
  icon?: string;
  kind?: "primary" | "plain" | "danger";
  disabled?: boolean;
  onPress(): void;
}) {
  const { colors } = props.theme;
  const kind = props.kind ?? "plain";
  const background = kind === "primary" ? colors.accent : kind === "danger" ? colors.statusDanger : colors.surface2;
  const foreground = kind === "plain" ? colors.foreground : colors.accentForeground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: !!props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        minHeight: 40,
        maxWidth: "100%",
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: background,
        opacity: props.disabled ? 0.5 : pressed ? 0.8 : 1,
      })}
    >
      {props.icon ? <Icon name={props.icon} size={14} color={foreground} /> : null}
      <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: "600", color: foreground }}>{props.label}</Text>
    </Pressable>
  );
}

export function Label({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foregroundMuted, marginBottom: 6 }}>{children}</Text>;
}

export function inputStyle(theme: Theme, multiline = false) {
  return {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 40,
    fontSize: 14,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    ...(multiline ? { minHeight: 90, textAlignVertical: "top" as const } : {}),
  };
}
