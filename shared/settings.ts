import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The plugin's settings, kept by the daemon (`host` scope, so the server reads them and every app
 * shares them) and edited in Settings → Plugins → Taskbook.
 */
export const taskbookSettings = defineSettings({
  id: "taskbook",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Days a finished item keeps its status before it is archived; 0 never archives. */
    archiveAfterDays: z.number().int().min(0).max(3650).default(14),
  }),
});
export type TaskbookSettings = z.infer<typeof taskbookSettings.schema>;

/** The settings before they load, or while the stored ones are invalid. */
export const DEFAULT_SETTINGS: TaskbookSettings = taskbookSettings.schema.parse({});
