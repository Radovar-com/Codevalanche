/**
 * Typed domain error for Studio UI, Projects views, Handoff, PR/Git,
 * Activity, Sidebar, and Preview/Media flows.
 */
export const CODEVALANCHE_STUDIO_ERROR_CODE = {
  prReviewFailed: "pr_review_failed",
  prCreateFailed: "pr_create_failed",
  prChooseWorkspace: "pr_choose_workspace",
  prReviewStagedFirst: "pr_review_staged_first",
  prReadFailed: "pr_read_failed",
  gitLoadPullRequestStateFailed: "git_load_pull_request_state_failed",
  desktopProviderSettingsSyncFailed: "desktop_provider_settings_sync_failed",
  activitySnapshotNotReady: "activity_snapshot_not_ready",
  activityContextNotReady: "activity_context_not_ready",
  sidebarLoadChatsFailed: "sidebar_load_chats_failed",
  projectlessTaskPrepareSpaceFailed: "projectless_task_prepare_space_failed",
  projectlessTaskCreateFailed: "projectless_task_create_failed",
  harnessCommandBindingChanged: "harness_command_binding_changed",
  harnessPromptExpansionFailed: "harness_prompt_expansion_failed",
  sha256Unavailable: "sha256_unavailable",
  isolatedComposerVoiceSample: "isolated_composer_voice_sample",
  browserScreenshotEmpty: "browser_screenshot_empty",
  browserScreenshotWrongType: "browser_screenshot_wrong_type",
  browserScreenshotInvalidPng: "browser_screenshot_invalid_png",
  previewLogReadFailed: "preview_log_read_failed",
  connectedServicesInvalidResponse: "connected_services_invalid_response",
  clipboardUnavailable: "clipboard_unavailable",
  vitrinaInventoryUnavailable: "vitrina_inventory_unavailable",
  vitrinaIconCatalogUnavailable: "vitrina_icon_catalog_unavailable",
  vitrinaShortcutMissing: "vitrina_shortcut_missing",
  vitrinaColorInventoryUnavailable: "vitrina_color_inventory_unavailable",
} as const

export class CodevalancheStudioError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheStudioError"
    this.code = code
  }
}

export function isCodevalancheStudioError(
  error: unknown,
  code?: string,
): error is CodevalancheStudioError {
  // By name and code, not instanceof: a second copy of this module in another bundle chunk makes instanceof false.
  return error instanceof Error && error.name === "CodevalancheStudioError" && typeof (error as { code?: unknown }).code === "string"
    && (code === undefined || (error as { code?: unknown }).code === code)
}
