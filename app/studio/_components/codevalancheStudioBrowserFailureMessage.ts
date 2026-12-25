import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/** Only closed status/code matches select copy; service text never becomes a notice. */
export function formatCodevalancheStudioBrowserFailure(
  operation: "screenshot" | "screenshotSend" | "viewport" | "navigation" | "history" | "settingsRead" | "settingsSave",
  failure: { status?: number; code?: unknown } = {},
): string {
  if (operation === "screenshotSend") {
    return `${studioT("studio.browser.screenshotSendFailed")} [CV-PREVIEW-011]`
  }
  if (operation === "settingsRead") {
    return `${studioT("studio.browser.settingsReadFailed")} [CV-PREVIEW-008]`
  }
  if (operation === "settingsSave") {
    return failure.code === "settings_revision_conflict"
      ? `${studioT("studio.browser.settingsChanged")} [CV-PREVIEW-010]`
      : `${studioT("studio.browser.settingsSaveFailed")} [CV-PREVIEW-009]`
  }
  if (operation === "navigation" || operation === "history") {
    if (failure.code === "user_browser_tab_not_found") {
      return `${studioT("studio.browser.nativeTabUnavailable")} [CV-PREVIEW-005]`
    }
    if (failure.code === "user_browser_url_denied") {
      return `${studioT("studio.browser.nativeUrlDenied")} [CV-PREVIEW-006]`
    }
    return operation === "history"
      ? `${studioT("studio.browser.historyRefused")} [CV-PREVIEW-007]`
      : `${studioT("studio.browser.nativeNavigationFailed")} [CV-PREVIEW-004]`
  }
  if (failure.status === 401) {
    return `${studioT("studio.browser.captureSessionRequired")} [CV-PREVIEW-012]`
  }
  if (failure.status === 403) {
    return `${studioT("studio.browser.captureAccessDenied")} [CV-PREVIEW-013]`
  }
  if (failure.status === 409) {
    return `${studioT("studio.browser.screenshotPreviewUnavailable")} [CV-PREVIEW-003]`
  }
  const code = operation === "viewport" ? "CV-PREVIEW-002" : "CV-PREVIEW-001"
  return `${studioT("studio.browser.screenshotFailed")} [${code}]`
}

/** A tab whose address was refused, and the page it went back to (null: it had none). */
export type CodevalancheStudioBrowserRefusedTab = { readonly tabId: string; readonly backTo: string | null }

/**
 * "Check the address" is answered once the tab opens a page. The page it only
 * went back to answers nothing, and every other notice stays.
 */
export function codevalancheStudioBrowserNoticeAfterPageLoad(
  notice: string | null, refused: CodevalancheStudioBrowserRefusedTab | null, loaded: { readonly tabId: string; readonly url: string },
): string | null {
  if (refused?.tabId !== loaded.tabId || refused.backTo === loaded.url) return notice
  return notice === formatCodevalancheStudioBrowserFailure("navigation") ? null : notice
}
