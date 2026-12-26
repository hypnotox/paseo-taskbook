import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Modal as Dialog, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { errorMessage } from "paseo-plugin-core";
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { type ItemStatus, STATUS_LABEL, type Task } from "../shared/tasks";
import { menuPosition, moveOptions, OPTION_HEIGHT } from "./status-menu";
import { updateTask } from "./store";
import { statusColor, type Theme, tint } from "./ui";

interface MenuProps {
  theme: Theme;
  trigger: RefObject<View | null>;
  options: ItemStatus[];
  close(): void;
  onMove(status: ItemStatus): void;
}

/** Keep the menu inside the host dialog's focus trap, above both of its scroll views. */
const DialogMenu = createContext<((menu: MenuProps | null) => void) | null>(null);

/** Updating the floating menu leaves its trigger in the same mounted children. */
export function StatusDialog({
  title,
  open,
  onOpenChange,
  layout,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  layout: PluginHostProps["layout"];
  children: ReactNode;
}) {
  const [menu, setMenu] = useState<MenuProps | null>(null);
  const changeOpen = (next: boolean) => {
    // A compact sheet can already be dismissed when Paseo reports the change.
    if (!next && menu && !layout.compact && layout.platform === "web") return menu.close();
    onOpenChange(next);
  };
  return (
    <Dialog title={title} open={open} onOpenChange={changeOpen}>
      <Dialog.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
        <DialogMenu.Provider value={setMenu}>{children}</DialogMenu.Provider>
        {menu ? <StatusMenuLayer {...menu} /> : null}
      </Dialog.Content>
    </Dialog>
  );
}

/** Rows and details share the same immediate status change. Archived badges are always static. */
export function StatusBadge({ theme, task, readOnly }: { theme: Theme; task: Task; readOnly?: boolean }) {
  const toast = useToast();
  if (readOnly || task.archivedAt !== null) return <Face theme={theme} status={task.status} />;
  return (
    <StatusDropdown
      theme={theme}
      items={[task]}
      status={task.status}
      onMove={(status) => {
        updateTask(task.id, { status }).catch((err: unknown) => toast.error(`Moving ${task.key} failed: ${errorMessage(err)}`));
      }}
    />
  );
}

function Face({ theme, status, open }: { theme: Theme; status: ItemStatus | undefined; open?: boolean }) {
  const color = status && statusColor(theme, status);
  const { colors } = theme;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: status ? 8 : 12,
        paddingVertical: status ? 6 : 8,
        minHeight: status ? 0 : 40,
        borderRadius: 8,
        backgroundColor: color ? tint(color, open ? "40" : "1A") : colors.accent,
      }}
    >
      {color ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} /> : null}
      <Text
        style={{
          fontSize: status ? 12 : 14,
          fontWeight: status ? "400" : "600",
          color: status ? colors.foreground : colors.accentForeground,
        }}
      >
        {status ? STATUS_LABEL[status] : "Move to"}
      </Text>
      {open !== undefined ? (
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={13} color={status ? colors.foregroundMuted : colors.accentForeground} />
      ) : null}
    </View>
  );
}

interface DropdownProps {
  theme: Theme;
  items: readonly Pick<Task, "kind" | "status">[];
  /** A single row shows its status. The selection toolbar shows "Move to". */
  status?: ItemStatus;
  onMove(status: ItemStatus): void;
}

export function StatusDropdown({ theme, items, status, onMove }: DropdownProps) {
  const trigger = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const disabled = !items.length;
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <>
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={status ? `Status: ${STATUS_LABEL[status]}. Change status` : "Move to"}
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", opacity: disabled ? 0.45 : pressed ? 0.7 : 1 })}
      >
        <Face theme={theme} status={status} open={open} />
      </Pressable>
      {open && !disabled ? <Menu theme={theme} trigger={trigger} options={moveOptions(items)} close={close} onMove={onMove} /> : null}
    </>
  );
}

function Menu(props: MenuProps) {
  const show = useContext(DialogMenu);
  useLayoutEffect(() => {
    if (!show) return;
    show(props);
    return () => show(null);
  }, [show, props]);
  if (show) return null;
  return (
    <Modal transparent onRequestClose={props.close}>
      <StatusMenuLayer {...props} />
    </Modal>
  );
}

function StatusMenuLayer({ theme, trigger, options, close, onMove }: MenuProps) {
  const { colors } = theme;
  const layer = useRef<View>(null);
  const first = useRef<View>(null);
  const [position, setPosition] = useState<ReturnType<typeof menuPosition> | null>(null);
  const [hovered, setHovered] = useState<ItemStatus | null>(null);
  const placed = position !== null;
  useLayoutEffect(() => {
    if (placed) first.current?.focus();
  }, [placed]);
  const place = () => {
    layer.current?.measureInWindow((left, top, width, height) => {
      trigger.current?.measureInWindow((x, y, w, h) => {
        setPosition(menuPosition({ x: x - left, y: y - top, width: w, height: h }, { width, height }, options.length));
      });
    });
  };
  return (
    <View ref={layer} collapsable={false} onLayout={place} style={{ position: "absolute", inset: 0 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Dismiss status menu" onPress={close} style={{ flex: 1 }} />
      {position ? (
        <View
          style={{
            position: "absolute",
            ...position,
            padding: 4,
            backgroundColor: colors.surface1,
            borderRadius: 10,
            borderColor: colors.border,
            borderWidth: 1,
            boxShadow: "0 5px 18px rgba(0,0,0,0.28)",
          }}
        >
          <ScrollView keyboardShouldPersistTaps="handled">
            {options.map((status) => (
              <Pressable
                key={status}
                ref={status === options[0] ? first : undefined}
                accessibilityRole="button"
                accessibilityLabel={`Move to ${STATUS_LABEL[status]}`}
                onHoverIn={() => setHovered(status)}
                onHoverOut={() => setHovered(null)}
                onPress={() => {
                  close();
                  onMove(status);
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  minHeight: OPTION_HEIGHT,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  backgroundColor: pressed || hovered === status ? colors.surface2 : "transparent",
                })}
              >
                <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: statusColor(theme, status) }} />
                <Text style={{ flexShrink: 1, fontSize: 14, color: colors.foreground }}>{STATUS_LABEL[status]}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
