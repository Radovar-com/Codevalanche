/**
 * F1 (security audit, 22 Oct 2026): "Do you trust this folder?" before the
 * first Claude run in a folder, and the project menu's checkbox that changes
 * the answer later.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` rather than inside it, like
 * the panes' words: it is spread into that list as one contiguous block. None
 * of these messages carries a placeholder.
 */
export const CODEVALANCHE_STUDIO_CLAUDE_FOLDER_TRUST_LOCALE_KEYS = [
  "studio.controls.projectMenu.trustClaudeSettings",
  "studio.controls.projectMenu.trustClaudeSettingsHint",
  "studio.controls.projectMenu.trustClaudeSettingsFailed",
  "studio.controls.projectMenu.trustClaudeSettingsUnavailable",
  "studio.controls.projectMenu.trustClaudeSettingsNotWritten",
  "studio.composer.claudeFolderTrust.title",
  "studio.composer.claudeFolderTrust.body",
  "studio.composer.claudeFolderTrust.trust",
  "studio.composer.claudeFolderTrust.decline",
] as const
