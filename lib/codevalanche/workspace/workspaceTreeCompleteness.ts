import type { CodevalancheWorkspaceTreeEntry } from "./workspaceSchemas.ts"

/**
 * True when the engine stopped listing inside some folder (files_tree.rs). It marks that folder
 * alone, and a search drops a folder without a match, so the search must say it saw only a part.
 */
export function codevalancheWorkspaceTreeHidesFiles(entries: readonly CodevalancheWorkspaceTreeEntry[]): boolean {
  return entries.some((entry) => Boolean(entry.truncated) || codevalancheWorkspaceTreeHidesFiles(entry.children ?? []))
}
