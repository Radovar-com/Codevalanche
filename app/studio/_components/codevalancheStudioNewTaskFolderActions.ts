import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveNewTaskFolderChoice } from "./codevalancheStudioNewTaskPlaceModel"
import { normalizeCodevalancheAdditionalFolderPaths } from "@/lib/codevalanche/workspace/workspaceExecutionContext"
import { pickCodevalancheDesktopWorkspaceFolderFromGlobal, readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"

type NewTaskFolderActionsInput = {
  isIndividualTaskContext: boolean
  rootDir?: string | null
  handleProjectPickerOpenChange: (open: boolean) => void
  setAdditionalFolderPaths: (update: (paths: string[]) => string[]) => void
  selectComposerIndividualTask: (options: { additionalFolderPaths: string[]; carryEmptyFolders: true }) => Promise<unknown>
  setContextWorkspaceError: (message: string) => void
}

export function createNewTaskFolderActions({
  isIndividualTaskContext, rootDir, handleProjectPickerOpenChange,
  setAdditionalFolderPaths, selectComposerIndividualTask, setContextWorkspaceError,
}: NewTaskFolderActionsInput) {
  /**
   * New task (owner, 8 Nov 2026): a folder chosen there stays a folder for the
   * task's agent and the task stays in Tasks. A draft sitting in a project
   * moves to Tasks first and takes the folder along; the project's own draft
   * keeps the folders it had.
   */
  async function chooseNewTaskFolder(folderPath: string) {
    handleProjectPickerOpenChange(false)
    if (resolveNewTaskFolderChoice({ individualTaskSelected: isIndividualTaskContext }) === "add-folder") {
      setAdditionalFolderPaths((paths) => normalizeCodevalancheAdditionalFolderPaths([...paths, folderPath], rootDir))
      return
    }
    // The folder travels as an argument, never through this project's state:
    // the project's own draft keeps its folders, and an empty box still carries it.
    await selectComposerIndividualTask({ additionalFolderPaths: [folderPath], carryEmptyFolders: true })
  }
  async function pickNewTaskFolder() {
    if (!readCodevalancheDesktopModeFromGlobal().enabled) {
      setContextWorkspaceError(studioT("studio.core.existingFolderSelectionIsAvailableInTheDesktopApp"))
      return
    }
    const picked = await pickCodevalancheDesktopWorkspaceFolderFromGlobal()
    if (picked.canceled) return
    if (!picked.ok || !picked.path) {
      setContextWorkspaceError(picked.error || studioT("studio.shell.openFolderFailed"))
      return
    }
    await chooseNewTaskFolder(picked.path)
  }

  return { chooseNewTaskFolder, pickNewTaskFolder }
}
