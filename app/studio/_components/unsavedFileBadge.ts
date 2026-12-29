import type { CodevalancheStudioPaneBadge } from "./codevalancheStudioPaneRegistry.ts"
import type { useFileEditorController } from "./containers/FileEditorContainer"

/** The dot on Files: the file on screen, in this project's own copy, holds edits that are not saved. */
export function unsavedFileBadge({ loading, selected, workspaceId, path, editor }: {
  loading: boolean
  selected: { workspace?: { id: string } | null; agentCopy?: string | null } | null | undefined
  workspaceId: string
  path: string | null | undefined
  editor: ReturnType<typeof useFileEditorController>
}): CodevalancheStudioPaneBadge | null {
  if (loading || !path || selected?.workspace?.id !== workspaceId) return null
  if (!editor?.isDirty || editor.activeCodeSelectedPath !== path) return null
  const saved = editor.state
  return saved?.serverWorkspaceId === workspaceId && saved.serverPath === path
    && saved.serverAgentCopy === (selected.agentCopy ?? null)
    ? { type: "dot", describedBy: "studio.remaining.unsaved" } : null
}
