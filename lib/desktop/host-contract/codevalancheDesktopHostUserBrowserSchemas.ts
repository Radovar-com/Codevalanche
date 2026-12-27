import { type OverlayRequest } from "../../generated/contracts/desktop-display-bounds.ts"
import { type TabFailure, type TabReply, type TabRequest } from "../../generated/contracts/desktop-host/tab-replies.ts"
import type { CodevalancheDesktopHostUserBrowserEvent } from "../../generated/contracts/user-browser-event/index.ts"

export type CodevalancheDesktopHostUserBrowserBounds = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type CodevalancheDesktopHostUserBrowserCreateTabRequest = TabRequest["create_tab"]

export type CodevalancheDesktopHostUserBrowserNavigateTabRequest = TabRequest["navigate_tab"]

export type CodevalancheDesktopHostUserBrowserTraverseHistoryRequest = TabRequest["traverse_history"]

export type CodevalancheDesktopHostUserBrowserSetTabBoundsRequest = TabRequest["set_tab_bounds"]

export type CodevalancheDesktopHostUserBrowserSetTabVisibilityRequest = TabRequest["set_tab_visibility"]

/** One opening in the tab's window, in the page's own whole pixels (`radius` rounds its corners). */
export type CodevalancheDesktopHostUserBrowserCutout = CodevalancheDesktopHostUserBrowserBounds & {
  readonly radius: number
}

export type CodevalancheDesktopHostUserBrowserCloseTabRequest = TabRequest["close_tab"]

/**
 * Run a script the Studio wrote inside one of its own tabs. This is how the
 * annotation overlay reaches a page no preview proxy injected it into; the
 * page answers through the `inspector` event below.
 */
export type CodevalancheDesktopHostUserBrowserEvalScriptRequest = OverlayRequest

export type { TabFailure as CodevalancheDesktopHostUserBrowserLifecycleError }
export type CodevalancheDesktopHostUserBrowserLifecycleResult = TabReply

/** The shell's own event union; `pressed`: the shell saw a person press in that tab just before this frame. */
export type { CodevalancheDesktopHostUserBrowserEvent }

export const CODEVALANCHE_DESKTOP_HOST_USER_BROWSER_CUTOVER_SCHEMA_IDS = Object.freeze({
  "userBrowser.agent": Object.freeze(["CodevalancheDesktopHostUserBrowserAgentRequest", "CodevalancheDesktopHostUserBrowserAgentResult"]),
  "userBrowser.createTab": Object.freeze(["CodevalancheDesktopHostUserBrowserCreateTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.evalScript": Object.freeze(["CodevalancheDesktopHostUserBrowserEvalScriptRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.navigateTab": Object.freeze(["CodevalancheDesktopHostUserBrowserNavigateTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.traverseHistory": Object.freeze(["CodevalancheDesktopHostUserBrowserTraverseHistoryRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.setTabBounds": Object.freeze(["CodevalancheDesktopHostUserBrowserSetTabBoundsRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.setTabCutouts": Object.freeze(["CodevalancheDesktopHostUserBrowserSetTabCutoutsRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.setTabVisibility": Object.freeze(["CodevalancheDesktopHostUserBrowserSetTabVisibilityRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.closeTab": Object.freeze(["CodevalancheDesktopHostUserBrowserCloseTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.onUserBrowserEvent": Object.freeze(["CodevalancheDesktopHostUserBrowserSubscribeRequest", "CodevalancheDesktopHostUserBrowserEvent"]),
})
