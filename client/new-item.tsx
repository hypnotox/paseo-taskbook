import { useState } from "react";
import { Text, View } from "react-native";
import type { Project, TaskProjectId } from "../shared/projects";
import type { Task } from "../shared/tasks";
import { newItemStart } from "./projects";
import { TaskEditor } from "./task-editor";
import { Chip, Label, type Theme } from "./ui";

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
 * from names none, the user picks one first (`newItemStart`).
 */
export function NewItemEditor({ theme, projects, projectId, note, onDone, onCancel }: NewItemProps) {
  const [picked, setPicked] = useState<TaskProjectId | null>(null);
  const start = newItemStart(projects, projectId ?? picked);
  if (start.kind === "none") {
    return <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>Create a project first: every item belongs to one.</Text>;
  }
  if (start.kind === "pick") {
    return (
      <View>
        <Label theme={theme}>{`Project of the new ${note ? "note" : "task"}`}</Label>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {start.projects.map((project) => (
            <Chip key={project.id} theme={theme} icon="Folder" label={project.name} onPress={() => setPicked(project.id)} />
          ))}
        </View>
      </View>
    );
  }
  return <TaskEditor theme={theme} projects={projects} target={{ projectId: start.projectId, note }} onDone={onDone} onCancel={onCancel} />;
}
