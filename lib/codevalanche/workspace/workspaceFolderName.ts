import { truncateCodevalancheText } from "../text/codevalancheTextBoundary.ts"
import { CODEVALANCHE_WORKSPACE_NAME_MAX_CHARS } from "./workspaceNamePolicy.ts"

/**
 * The project name a folder gives: its last segment, at most as long as the
 * engine takes. A folder may be named with up to 255 characters, and the
 * engine refuses the whole project for a longer name. "" when there is none.
 */
export function codevalancheWorkspaceNameFromFolder(folderPath: string): string {
  const segment = folderPath.split(/[\\/]+/).map(part => part.trim()).filter(Boolean).at(-1) ?? ""
  return truncateCodevalancheText(segment, CODEVALANCHE_WORKSPACE_NAME_MAX_CHARS).trimEnd()
}
