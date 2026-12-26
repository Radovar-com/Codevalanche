import { z } from "zod"
import { WORKSPACE_NAME_SCALARS } from "../../generated/contracts/wire-constants/wire-constants.ts"

export const CodevalancheWorkspaceNameSchema = z.string()
  .trim()
  .min(1)
  .max(WORKSPACE_NAME_SCALARS)

const INVISIBLE_NAME_CHARACTERS = /[\s\p{Default_Ignorable_Code_Point}⠀]/gu

/**
 * A name the sidebar can show: not only spaces and zero-width marks (U+200B,
 * U+2060, U+FEFF, the Hangul filler U+3164, the braille blank U+2800...),
 * which `trim()` keeps and a project row would then draw blank.
 */
export function hasVisibleCodevalancheWorkspaceName(name: string): boolean {
  return name.replace(INVISIBLE_NAME_CHARACTERS, "").length > 0
}

export class CodevalancheWorkspaceNameTakenError extends Error {
  readonly code = "workspace_name_taken"
  readonly projectName: string

  constructor(projectName: string) {
    super(`A project named ${projectName} already exists.`)
    this.name = "CodevalancheWorkspaceNameTakenError"
    this.projectName = projectName
  }
}

/**
 * The one lock every writer of a project's name holds (Rename, and Create
 * when it numbers the name), so two of them can never both take one name.
 */
export function buildCodevalancheWorkspaceNameLockKey(tenantId: string): string {
  return `workspace-rename-name:${tenantId}`
}

