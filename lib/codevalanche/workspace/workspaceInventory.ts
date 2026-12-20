import {
  collectWorkspaceInventoryFilePathsImpl,
  collectWorkspaceInventoryFilesImpl,
} from "./workspaceInventoryTraversal.ts"
import type { CodevalancheWorkspaceInventoryOptions } from "./workspaceInventoryContract.ts"

export {
  DEFAULT_WORKSPACE_INVENTORY_OPTIONS,
  type CodevalancheWorkspaceInventoryFile,
  type CodevalancheWorkspaceInventoryOptions,
  type CodevalancheWorkspaceInventorySkipReason,
} from "./workspaceInventoryContract.ts"

export async function collectWorkspaceInventoryFiles(
  workspaceRoot: string,
  options: CodevalancheWorkspaceInventoryOptions = {},
) {
  return await collectWorkspaceInventoryFilesImpl(workspaceRoot, options)
}

/**
 * Enumerates the same visible, workspace-contained paths as the full inventory
 * without statting, sniffing, or reading file contents. Use this for routing
 * decisions that need names only; content-bearing callers must use the bounded
 * inventory above.
 */
export async function collectWorkspaceInventoryFilePaths(
  workspaceRoot: string,
) {
  return await collectWorkspaceInventoryFilePathsImpl(workspaceRoot)
}
