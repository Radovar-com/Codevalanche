// Kept identical to the copies in codevalancheNativePermission.ts (see tests/shared/native-permission-contract-sync.test.mts).
export const CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID = "codevalanche:harness-default"

/**
 * A value Gemini CLI's argv carries as `--approval-mode <value>` and reads back
 * as exactly that value: the shape of its own choices (`default`, `auto_edit`,
 * …), never one that could be taken for a flag.
 */
export function isCodevalancheGeminiApprovalModeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value)
}
