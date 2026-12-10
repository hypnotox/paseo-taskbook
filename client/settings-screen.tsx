import { useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { DEFAULT_SETTINGS, taskbookSettings } from "../shared/settings";

/** The choices for archiving, as the select's string values; "0" never archives. */
const ARCHIVE_DAYS = [0, 3, 7, 14, 30, 60, 90] as const;
const ARCHIVE_OPTIONS = ARCHIVE_DAYS.map((days) => ({ label: days === 0 ? "Never" : `After ${days} days`, value: String(days) }));

/** Settings → Plugins → Taskbook. */
export function TaskbookSettingsScreen() {
  const settings = useSettings(taskbookSettings);
  if (settings.status === "loading") return <Loading />;
  const ready = settings.status === "ready";
  const values = ready ? settings.values : DEFAULT_SETTINGS;
  // A value set outside these choices (by editing the file) still shows as itself.
  const current = String(values.archiveAfterDays);
  const options = ARCHIVE_OPTIONS.some((option) => option.value === current)
    ? ARCHIVE_OPTIONS
    : [...ARCHIVE_OPTIONS, { label: `After ${current} days`, value: current }];
  return (
    <SettingsSection title="Taskbook">
      <SettingsSelect<string>
        label="Archive finished items"
        hint="Done and cancelled tasks and epics, and processed and discarded notes, leave the board once their status has not changed for this long. They stay in the board's Archived view, and agents still find them."
        value={current}
        options={options}
        onValueChange={(value) => {
          if (ready) void settings.save({ ...settings.values, archiveAfterDays: Number(value) }, settings.revision);
        }}
        disabled={!ready || settings.saving}
        error={ready ? settings.saveError : settings.error}
      />
    </SettingsSection>
  );
}
