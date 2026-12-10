import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Image, Pressable, Text, useWindowDimensions, View } from "react-native";
import { DOWNLOAD_CHUNK_BYTES, readAttachmentRpc, sizeText } from "../shared/attachments";
import type { Attachment } from "../shared/tasks";
import { connected } from "./store";
import { Button, type Theme } from "./ui";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Full images already loaded, by attachment id, newest last; an attachment never changes. */
const loaded = new Map<number, string>();
/** Few, since a full image can be tens of megabytes as a data URL. */
const LOADED_KEPT = 4;

/** The whole file as a data URL, read chunk by chunk; `onProgress` gets the bytes read so far. */
async function loadImage(attachment: Attachment, onProgress: (bytes: number) => void): Promise<string> {
  const cached = loaded.get(attachment.id);
  if (cached) return cached;
  const parts: string[] = [];
  let offset = 0;
  let size = attachment.size;
  let mime = attachment.mime;
  do {
    const chunk = await connected().rpc(readAttachmentRpc, { attachmentId: attachment.id, offset });
    // Every chunk but the last is DOWNLOAD_CHUNK_BYTES, a multiple of 3, so the base64 parts join.
    if (!chunk.data) break;
    parts.push(chunk.data);
    size = chunk.size;
    mime = chunk.mime;
    offset += DOWNLOAD_CHUNK_BYTES;
    onProgress(Math.min(offset, size));
  } while (offset < size);
  const url = `data:${mime};base64,${parts.join("")}`;
  loaded.set(attachment.id, url);
  if (loaded.size > LOADED_KEPT) loaded.delete(loaded.keys().next().value as number);
  return url;
}

type Shown =
  | { state: "loading"; bytes: number }
  | { state: "ready"; url: string; width: number; height: number }
  | { state: "failed"; error: string };

function useFullImage(attachment: Attachment): Shown {
  const [shown, setShown] = useState<Shown>({ state: "loading", bytes: 0 });
  // biome-ignore lint/correctness/useExhaustiveDependencies: an attachment never changes, so its id is enough; the object changes identity on each board push.
  useEffect(() => {
    let live = true;
    setShown({ state: "loading", bytes: 0 });
    loadImage(attachment, (bytes) => {
      if (live) setShown({ state: "loading", bytes });
    })
      .then(
        (url) =>
          new Promise<Shown>((resolve) =>
            Image.getSize(
              url,
              (width, height) => resolve({ state: "ready", url, width, height }),
              (err: unknown) => resolve({ state: "failed", error: `This image cannot be shown here (${errorText(err)}).` }),
            ),
          ),
      )
      .then((next) => {
        if (live) setShown(next);
      })
      .catch((err: unknown) => {
        if (live) setShown({ state: "failed", error: `Loading ${attachment.name} failed: ${errorText(err)}` });
      });
    return () => {
      live = false;
    };
  }, [attachment.id]);
  return shown;
}

/**
 * An item's images one at a time, at full resolution: fitted to the space, or at 1:1 with
 * scrolling to pan; pressing the image switches. Previous and next step through the item's images.
 */
export function ImageViewer(props: { theme: Theme; images: readonly Attachment[]; startId: number; onClose(): void }) {
  const { theme, images, onClose } = props;
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      images.findIndex((image) => image.id === props.startId),
    ),
  );
  const [actual, setActual] = useState(false);
  const [width, setWidth] = useState(0);
  const window = useWindowDimensions();
  // The item may lose images while the viewer is open.
  const attachment = images[Math.min(index, images.length - 1)];
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes when the image disappears, not when the parent passes a new callback.
  useEffect(() => {
    if (!attachment) onClose();
  }, [attachment]);
  if (!attachment) return null;
  return (
    <ViewerBody
      key={attachment.id}
      theme={theme}
      attachment={attachment}
      position={images.length > 1 ? `${index + 1} / ${images.length}` : null}
      actual={actual}
      onToggle={() => setActual(!actual)}
      width={width}
      onWidth={setWidth}
      maxHeight={Math.max(240, window.height * 0.62)}
      onPrevious={images.length > 1 ? () => setIndex((index - 1 + images.length) % images.length) : undefined}
      onNext={images.length > 1 ? () => setIndex((index + 1) % images.length) : undefined}
      onClose={onClose}
    />
  );
}

function ViewerBody(props: {
  theme: Theme;
  attachment: Attachment;
  position: string | null;
  actual: boolean;
  onToggle(): void;
  width: number;
  onWidth(width: number): void;
  maxHeight: number;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  onClose(): void;
}) {
  const { theme, attachment, actual, width, maxHeight } = props;
  const { colors } = theme;
  const shown = useFullImage(attachment);
  // Fitted: shrunk to the space, never enlarged. 1:1 only matters when fitting shrinks it.
  const scale = shown.state === "ready" && width > 0 ? Math.min(1, width / shown.width, maxHeight / shown.height) : 1;
  const shrunk = scale < 1;
  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Button theme={theme} icon="ArrowLeft" label="Back" onPress={props.onClose} />
        <Text style={{ flex: 1, minWidth: 120, fontSize: 13, color: colors.foreground }} numberOfLines={1}>
          {attachment.name}
        </Text>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {[shown.state === "ready" ? `${shown.width}×${shown.height}` : null, sizeText(attachment.size), props.position]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      <View
        onLayout={(event) => props.onWidth(event.nativeEvent.layout.width)}
        style={{
          minHeight: 160,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        }}
      >
        {shown.state === "loading" ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, padding: 16 }}>
            {`Loading… ${sizeText(shown.bytes)} of ${sizeText(attachment.size)}`}
          </Text>
        ) : shown.state === "failed" ? (
          <Text style={{ fontSize: 12, color: colors.statusDanger, padding: 16 }}>{shown.error}</Text>
        ) : actual && shrunk ? (
          // 1:1: one scroll view per axis, since a React Native scroll view pans in one direction.
          <ScrollView style={{ maxHeight, width: "100%" }}>
            <ScrollView horizontal>
              <Pressable accessibilityRole="button" accessibilityLabel="Fit to the space" onPress={props.onToggle}>
                <Image
                  source={{ uri: shown.url }}
                  accessibilityLabel={attachment.name}
                  style={{ width: shown.width, height: shown.height }}
                />
              </Pressable>
            </ScrollView>
          </ScrollView>
        ) : (
          <Pressable
            accessibilityRole={shrunk ? "button" : "image"}
            accessibilityLabel={shrunk ? "Show at 1:1" : attachment.name}
            disabled={!shrunk}
            onPress={props.onToggle}
          >
            <Image
              source={{ uri: shown.url }}
              accessibilityLabel={attachment.name}
              style={{ width: shown.width * scale, height: shown.height * scale }}
            />
          </Pressable>
        )}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {props.onPrevious ? <Button theme={theme} icon="ChevronLeft" label="Previous" onPress={props.onPrevious} /> : null}
        {props.onNext ? <Button theme={theme} icon="ChevronRight" label="Next" onPress={props.onNext} /> : null}
        <View style={{ flex: 1 }} />
        {shown.state === "ready" && shrunk ? (
          <Pressable accessibilityRole="button" onPress={props.onToggle} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name={actual ? "Minimize2" : "Maximize2"} size={13} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{actual ? "Fit" : "1:1"}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
