import { normalizeCodevalancheAdditionalFolderPaths, type CodevalancheComposerExecutionContext } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"
import { readCodevalancheStudioProjectFolders } from "./codevalancheStudioProjectFolders.ts"

/**
 * What a conversation keeps as its own from a message's context: nothing when it only had the project's folders.
 * Kept as its own, a folder taken out of the project later would still go with its next message.
 */
export function withoutCodevalancheStudioProjectFolders<Context extends CodevalancheComposerExecutionContext>(
  context: Context | undefined,
  workspace: { id?: string | null; rootDir?: string | null } | null | undefined,
): Context | undefined {
  const project = readCodevalancheStudioProjectFolders(workspace?.id)
  if (!context || context.environment || !project.length) return context
  const folders = (paths: readonly string[]) => JSON.stringify(normalizeCodevalancheAdditionalFolderPaths(paths, workspace?.rootDir))
  return folders(context.additionalFolderPaths) === folders(project) ? undefined : context
}
