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

