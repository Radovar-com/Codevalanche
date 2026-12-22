import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"

/** Which machine a folder list is on, as the engine reports it from the path's shape. */
export type CodevalancheFolderGroupKind = "pc" | "mac" | "system"

/** The folder picker heading is worded in the UI language, never taken as text from the engine. */
export function folderGroupHeadingKey(kind: CodevalancheFolderGroupKind | undefined): CodevalancheStudioLocaleKey {
  if (kind === "pc") return "studio.core.foldersOnThisPc"
  if (kind === "mac") return "studio.core.foldersOnThisMac"
  return "studio.core.foldersOnThisSystem"
}
