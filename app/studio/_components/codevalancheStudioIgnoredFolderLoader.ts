import { replyJson } from "./replyJson.ts"
import { readIgnoredFolderReply } from "../../../lib/codevalanche/workspace/schemas/workspaceTree.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"

export type CodevalancheStudioIgnoredFolderEntries =
  Pick<NonNullable<ReturnType<typeof readIgnoredFolderReply>>["folder"], "entries" | "truncated">

export type CodevalancheStudioIgnoredFolderLoader = (
  folderPath: string,
  signal: AbortSignal,
) => Promise<CodevalancheStudioIgnoredFolderEntries>

/**
 * The one read behind a folder's first opening: the studio-files route's
 * `?folder=` answer, checked field by field. Anything else is a failure the
 * row reports, never an empty folder.
 */
export function createCodevalancheStudioIgnoredFolderLoader(workspaceId: string): CodevalancheStudioIgnoredFolderLoader {
  return async (folderPath, signal) => {
    const response = await requestCodevalancheWorkspace(workspaceId, `/studio-files?folder=${encodeURIComponent(folderPath)}`,
      { cache: "no-store", signal },
    )
    const payload = readIgnoredFolderReply(await replyJson(response), folderPath)
    if (!response.ok || !payload) {
      throw new CodevalancheStudioError("codevalanche_workspace_tree_folder_unavailable")
    }
    return payload.folder
  }
}
