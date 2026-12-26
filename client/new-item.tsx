import { useState } from "react";
import { Text, View } from "react-native";
import type { Project, TaskProjectId } from "../shared/projects";
import type { Task } from "../shared/tasks";
import { ProjectChoices } from "./project-forms";
import { newItemStart } from "./projects";
import { NewBoardForm } from "./projects-view";
import { TaskEditor } from "./task-editor";
import { Label, type Theme } from "./ui";

interface NewItemProps {
  theme: Theme;
  projects: readonly Project[];
  /** The project the editor was opened for; null where the place names none, so the user picks one first. */
  projectId: TaskProjectId | null;
  note: boolean;
  onDone(task: Task | null): void;
  onCancel(): void;
}

/**
 * The editor for a new item. Every item belongs to a project, so where the place it was opened
 * from names none, the user picks one first, or creates the first one (`newItemStart`).
 */
export function NewItemEditor({ theme, projects, projectId, note, onDone, onCancel }: NewItemProps) {
  const [picked, setPicked] = useState<TaskProjectId | null>(null);
  const start = newItemStart(projects, projectId ?? picked);
  if (start.kind === "none") {
    // The created project is the only one, so the editor opens in it once the board has it.
    return (
      <View style={{ gap: 12 }}>
        <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted }}>Create a board first. Every item belongs to one.</Text>
        <NewBoardForm theme={theme} projects={projects} tree={null} onCancel={onCancel} />
      </View>
    );
  }
  if (start.kind === "pick") {
    return (
      <View>
        <Label theme={theme}>{`Board for the new ${note ? "note" : "task"}`}</Label>
        <ProjectChoices theme={theme} projects={start.projects} onPick={setPicked} />
      </View>
    );
  }
  return (
    <TaskEditor
      theme={theme}
      projects={projects}
      target={{ projectId: start.projectId, note }}
      autoFocus
      onDone={onDone}
      onCancel={onCancel}
    />
  );
}
