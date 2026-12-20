/**
 * What choosing a folder means on New task: the task stays a task. When the
 * draft already sits in Tasks the folder is only added for the agent; when it
 * sits in a project, the draft first moves to Tasks, taking the folder along.
 */
export function resolveNewTaskFolderChoice(input: {
  readonly individualTaskSelected: boolean
}): "add-folder" | "move-to-tasks-with-folder" {
  return input.individualTaskSelected ? "add-folder" : "move-to-tasks-with-folder"
}
