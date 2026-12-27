import { limitTypedScalars, limitUnicodeScalars, type ScalarLimitedField } from "../../limitUnicodeScalars.ts"
import { WORKSPACE_FILE_TITLE_SCALARS, WORKSPACE_NAME_SCALARS } from "../../generated/contracts/wire-constants/wire-constants.ts"

/** Both native limits count Unicode scalar values. The name and the optional
 * file title are independent contracts even when the two numbers agree. */
export function limitWorkspaceName(value: string) {
  return limitUnicodeScalars(value, WORKSPACE_NAME_SCALARS)
}

export function limitTypedWorkspaceName(field: ScalarLimitedField) {
  return limitTypedScalars(field, WORKSPACE_NAME_SCALARS)
}

export function limitTypedWorkspaceFileTitle(field: ScalarLimitedField) {
  return limitTypedScalars(field, WORKSPACE_FILE_TITLE_SCALARS)
}
