import { HtmlFrame, type HtmlFrameErrorEvent, type HtmlFrameHandle, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  removeAttachmentRpc,
  sizeText,
  thumbnailRpc,
  uploadAbortRpc,
  uploadBeginRpc,
  uploadChunkRpc,
  uploadFinishRpc,
} from "../shared/attachments";
import type { Attachment, Task } from "../shared/tasks";
import { connected } from "./store";
import { Button, Label, type Theme } from "./ui";
import { uploadPage } from "./upload-page";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** What the upload page posts; see `upload-page.ts`. */
const frameMessage = z.discriminatedUnion("taskbook", [
  z.object({
    taskbook: z.literal("call"),
    req: z.number().int(),
    method: z.enum(["begin", "chunk", "finish", "abort"]),
    input: z.unknown(),
  }),
  z.object({ taskbook: z.literal("uploaded"), name: z.string() }),
  z.object({ taskbook: z.literal("failed"), name: z.string(), error: z.string() }),
]);
type FrameCall = Extract<z.infer<typeof frameMessage>, { taskbook: "call" }>;

/** The page names no item: the host adds the editor's, so a page can only upload to it. */
const beginInput = uploadBeginRpc.input.omit({ taskId: true });

async function forward(taskId: number, { method, input }: FrameCall): Promise<unknown> {
  const client = connected();
  switch (method) {
    case "begin":
      return client.rpc(uploadBeginRpc, { ...beginInput.parse(input), taskId });
    case "chunk":
      return client.rpc(uploadChunkRpc, uploadChunkRpc.input.parse(input));
    case "finish":
      return client.rpc(uploadFinishRpc, uploadFinishRpc.input.parse(input));
    case "abort":
      return client.rpc(uploadAbortRpc, uploadAbortRpc.input.parse(input));
  }
}

/** The upload area: pickers, drop and paste, in a frame whose page sends the files in chunks. */
function UploadFrame({ theme, taskId }: { theme: Theme; taskId: number }) {
  const frame = useRef<HtmlFrameHandle>(null);
  const toast = useToast();
  // A new page only when the colours change; rebuilding it would drop an upload in progress.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the colours' value; the theme object changes identity, and a new page would drop an upload in progress.
  const html = useMemo(() => uploadPage(theme), [JSON.stringify(theme.colors)]);
  const onMessage = useCallback(
    (raw: unknown) => {
      const parsed = frameMessage.safeParse(raw);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.taskbook === "uploaded") return toast.show(`Attached ${message.name}`, { variant: "success" });
      if (message.taskbook === "failed") return toast.error(`${message.name}: ${message.error}`);
      const reply = (body: { ok: true; result: unknown } | { ok: false; error: string }) =>
        frame.current?.postMessage({ taskbook: "reply", req: message.req, ...body });
      forward(taskId, message).then(
        (result) => reply({ ok: true, result }),
        (err: unknown) => reply({ ok: false, error: errorText(err) }),
      );
    },
    [taskId, toast],
  );
  const onError = useCallback((event: HtmlFrameErrorEvent) => {
    console.warn(`[taskbook] upload frame: ${event.type}: ${event.message}`);
  }, []);
  return <HtmlFrame ref={frame} html={html} autoHeight={{ min: 48, max: 320 }} onMessage={onMessage} onError={onError} />;
}

/** Previews already fetched, by attachment id; an attachment never changes, so they stay valid. */
const previews = new Map<number, string | null>();
const PREVIEWS_KEPT = 60;

function usePreview(attachment: Attachment): string | null {
  const [url, setUrl] = useState(() => previews.get(attachment.id) ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: an attachment never changes, so its id names the preview.
  useEffect(() => {
    if (previews.has(attachment.id)) return;
    let live = true;
    connected()
      .rpc(thumbnailRpc, { attachmentId: attachment.id })
      .then(({ url: fetched }) => {
        previews.set(attachment.id, fetched);
        // Oldest out first: a Map keeps insertion order.
        if (previews.size > PREVIEWS_KEPT) previews.delete(previews.keys().next().value as number);
        if (live) setUrl(fetched);
      })
      .catch((err: unknown) => console.warn(`[taskbook] preview of ${attachment.name} failed: ${errorText(err)}`));
    return () => {
      live = false;
    };
  }, [attachment.id]);
  return url;
}

const TILE = 96;
export const isImage = (attachment: Attachment) => attachment.mime.startsWith("image/");

interface TileProps {
  theme: Theme;
  attachment: Attachment;
  /** Absent in the item view, which removes nothing. */
  remove?: { armed: boolean; onArm(): void; onRemove(): void } | undefined;
  /** Opens the image in the viewer; absent in the editor. */
  onOpen?: (() => void) | undefined;
}

/** Remove, asking once: the first press arms it, the second deletes the file. */
function RemoveButton({ theme, attachment, remove }: TileProps) {
  if (!remove) return null;
  if (remove.armed) return <Button theme={theme} kind="danger" icon="Trash2" label="Remove?" onPress={remove.onRemove} />;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${attachment.name}`} onPress={remove.onArm} hitSlop={8}>
      <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function ImageTile(props: TileProps) {
  const { theme, attachment, onOpen } = props;
  const { colors } = theme;
  const url = usePreview(attachment);
  const armed = !!props.remove?.armed;
  return (
    <View style={{ width: TILE, gap: 4 }}>
      <Pressable
        accessibilityRole={onOpen ? "button" : "image"}
        accessibilityLabel={onOpen ? `View ${attachment.name}` : attachment.name}
        disabled={!onOpen}
        onPress={onOpen}
        style={({ pressed }) => ({
          width: TILE,
          height: TILE,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
          opacity: pressed ? 0.8 : 1,
        })}
      >
        {url ? (
          <Image source={{ uri: url }} accessibilityLabel={attachment.name} style={{ width: TILE, height: TILE }} resizeMode="cover" />
        ) : (
          <Icon name="Image" size={22} color={colors.foregroundMuted} />
        )}
      </Pressable>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Text style={{ flex: 1, fontSize: 11, color: colors.foregroundMuted }} numberOfLines={1}>
          {attachment.name}
        </Text>
        {armed ? null : <RemoveButton {...props} />}
      </View>
      {armed ? <RemoveButton {...props} /> : null}
    </View>
  );
}

function FileRow(props: TileProps) {
  const { theme, attachment } = props;
  const { colors } = theme;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name="File" size={14} color={colors.foregroundMuted} />
      <Text style={{ flexShrink: 1, fontSize: 13, color: colors.foreground }} numberOfLines={1}>
        {attachment.name}
      </Text>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{sizeText(attachment.size)}</Text>
      <RemoveButton {...props} />
    </View>
  );
}

/**
 * An item's attachments: image previews, other files with name and size, remove on each, and the
 * upload area. A new item gets the area once it has been saved. With `onOpenImage` (the item view)
 * it only lists them, and pressing an image opens it.
 */
export function AttachmentsSection({
  theme,
  task,
  onOpenImage,
}: {
  theme: Theme;
  task: Task | null;
  onOpenImage?(attachment: Attachment): void;
}) {
  const toast = useToast();
  const [armed, setArmed] = useState<number | null>(null);
  const attachments = task?.attachments ?? [];
  const images = attachments.filter(isImage);
  const files = attachments.filter((attachment) => !isImage(attachment));
  const remove = (attachment: Attachment) => {
    if (!task) return;
    setArmed(null);
    connected()
      .rpc(removeAttachmentRpc, { taskId: task.id, attachmentId: attachment.id })
      .then(() => toast.show(`Removed ${attachment.name}`))
      .catch((err: unknown) => toast.error(`Removing failed: ${errorText(err)}`));
  };
  const viewing = !!onOpenImage;
  const rowProps = (attachment: Attachment): TileProps => ({
    theme,
    attachment,
    remove: viewing
      ? undefined
      : { armed: armed === attachment.id, onArm: () => setArmed(attachment.id), onRemove: () => remove(attachment) },
    onOpen: onOpenImage ? () => onOpenImage(attachment) : undefined,
  });
  return (
    <View>
      <Label theme={theme}>Attachments</Label>
      <View style={{ gap: 8 }}>
        {images.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {images.map((attachment) => (
              <ImageTile key={attachment.id} {...rowProps(attachment)} />
            ))}
          </View>
        ) : null}
        {files.map((attachment) => (
          <FileRow key={attachment.id} {...rowProps(attachment)} />
        ))}
        {viewing ? null : task ? (
          <UploadFrame theme={theme} taskId={task.id} />
        ) : (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>Add the item first, then attach files.</Text>
        )}
      </View>
    </View>
  );
}
