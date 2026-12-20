import { readExactSerializableRecord } from "./readExactSerializableRecord.ts"

export type CodevalancheDesktopHostUserBrowserBounds = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type CodevalancheDesktopHostUserBrowserCreateTabRequest = {
  readonly workspaceId: string
  readonly tabId: string
  readonly url: string
  readonly bounds: CodevalancheDesktopHostUserBrowserBounds
  readonly visible: boolean
  /** Owner, 12 Oct 2026: the conversation whose tab it is; only that conversation's run works it. */
  readonly owner?: string
}

export type CodevalancheDesktopHostUserBrowserNavigateTabRequest = {
  readonly tabId: string
  readonly url: string
}

export type CodevalancheDesktopHostUserBrowserTraverseHistoryRequest = {
  readonly tabId: string
  readonly direction: "back" | "forward"
}

export type CodevalancheDesktopHostUserBrowserSetTabBoundsRequest = {
  readonly tabId: string
  readonly bounds: CodevalancheDesktopHostUserBrowserBounds
}

export type CodevalancheDesktopHostUserBrowserSetTabVisibilityRequest = {
  readonly tabId: string
  readonly visible: boolean
}

export type CodevalancheDesktopHostUserBrowserCloseTabRequest = {
  readonly tabId: string
}

/**
 * Run a script the Studio wrote inside one of its own tabs. This is how the
 * annotation overlay reaches a page no preview proxy injected it into; the
 * page answers through the `inspector` event below.
 */
export type CodevalancheDesktopHostUserBrowserEvalScriptRequest = {
  readonly tabId: string
  readonly script: string
}

export type CodevalancheDesktopHostUserBrowserLifecycleError =
  | "unauthorized_sender"
  | "host_authority_unavailable"
  | "user_browser_workspace_id_invalid"
  | "user_browser_tab_id_invalid"
  | "user_browser_url_denied"
  | "user_browser_bounds_invalid"
  | "user_browser_tab_already_exists"
  | "user_browser_tab_not_found"
  | "user_browser_operation_failed"

export type CodevalancheDesktopHostUserBrowserLifecycleResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: CodevalancheDesktopHostUserBrowserLifecycleError }

export type CodevalancheDesktopHostUserBrowserEvent =
  | { readonly type: "created"; readonly tabId: string; readonly workspaceDigest: string }
  | { readonly type: "loadStarted" | "loadFinished" | "sameDocumentNavigation" | "navigationDenied" | "downloadRefused" | "openUrlRequested" | "popupDenied"; readonly tabId: string; readonly url: string }
  | { readonly type: "historyChanged"; readonly tabId: string; readonly canGoBack: boolean; readonly canGoForward: boolean }
  | { readonly type: "permissionDenied"; readonly tabId: string; readonly permissionKind: number }
  | { readonly type: "boundsChanged"; readonly tabId: string; readonly bounds: CodevalancheDesktopHostUserBrowserBounds }
  | { readonly type: "visibilityChanged"; readonly tabId: string; readonly visible: boolean }
  | { readonly type: "closed"; readonly tabId: string }
  /** A frame the page-side inspector relayed; the inspector protocol validates it. */
  | { readonly type: "inspector"; readonly tabId: string; readonly payload: Readonly<Record<string, unknown>> }
  /**
   * The page named itself (owner, 12 Oct 2026): its title, with the http(s)
   * page the tab was on when it did. Bounded by the shell before it emits.
   */
  | { readonly type: "titleChanged"; readonly tabId: string; readonly url: string; readonly title: string }

const WORKSPACE_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,160}$/
const TAB_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/
const WORKSPACE_DIGEST_PATTERN = /^[a-f0-9]{16}$/
const MAX_URL_LENGTH = 2_048
/** UTF-16 units, the shell's own cut (`USER_BROWSER_MAX_TITLE_UTF16`). */
const MAX_TITLE_LENGTH = 512
const MAX_BOUND = 32_768
/** Same ceiling as the shell adapter: the overlay plus one message script. */
const MAX_SCRIPT_LENGTH = 1_048_576

const LIFECYCLE_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "host_authority_unavailable",
  "user_browser_workspace_id_invalid",
  "user_browser_tab_id_invalid",
  "user_browser_url_denied",
  "user_browser_bounds_invalid",
  "user_browser_tab_already_exists",
  "user_browser_tab_not_found",
  "user_browser_operation_failed",
])

function isExactId(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value)
}

function isBoundedEventUrl(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_URL_LENGTH && !value.includes("\0")
}

function isBrowserNavigationUrl(value: unknown): value is string {
  if (!isBoundedEventUrl(value)) return false
  if (value === "about:blank") return true
  try {
    const parsed = new URL(value)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
  } catch {
    return false
  }
}

export function isCodevalancheDesktopHostUserBrowserBounds(value: unknown): value is CodevalancheDesktopHostUserBrowserBounds {
  const bounds = readExactSerializableRecord(value, ["x", "y", "width", "height"])
  if (!bounds) return false
  return Number.isInteger(bounds.x)
    && Number.isInteger(bounds.y)
    && Number.isInteger(bounds.width)
    && Number.isInteger(bounds.height)
    && (bounds.x as number) >= 0
    && (bounds.y as number) >= 0
    && (bounds.x as number) <= MAX_BOUND
    && (bounds.y as number) <= MAX_BOUND
    && (bounds.width as number) >= 1
    && (bounds.height as number) >= 1
    && (bounds.width as number) <= MAX_BOUND
    && (bounds.height as number) <= MAX_BOUND
}

export function isCodevalancheDesktopHostUserBrowserCreateTabRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserCreateTabRequest {
  const owned = Boolean(value && typeof value === "object" && Object.hasOwn(value, "owner"))
  const request = readExactSerializableRecord(value, ["workspaceId", "tabId", "url", "bounds", "visible", ...(owned ? ["owner"] : [])])
  return (!owned || isExactId(request?.owner, TAB_ID_PATTERN))
    && isExactId(request?.workspaceId, WORKSPACE_ID_PATTERN)
    && isExactId(request?.tabId, TAB_ID_PATTERN)
    && isBrowserNavigationUrl(request?.url)
    && isCodevalancheDesktopHostUserBrowserBounds(request?.bounds)
    && typeof request?.visible === "boolean"
}

export function isCodevalancheDesktopHostUserBrowserNavigateTabRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserNavigateTabRequest {
  const request = readExactSerializableRecord(value, ["tabId", "url"])
  return isExactId(request?.tabId, TAB_ID_PATTERN) && isBrowserNavigationUrl(request?.url)
}

export function isCodevalancheDesktopHostUserBrowserTraverseHistoryRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserTraverseHistoryRequest {
  const request = readExactSerializableRecord(value, ["tabId", "direction"])
  return isExactId(request?.tabId, TAB_ID_PATTERN) && (request?.direction === "back" || request?.direction === "forward")
}

export function isCodevalancheDesktopHostUserBrowserSetTabBoundsRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserSetTabBoundsRequest {
  const request = readExactSerializableRecord(value, ["tabId", "bounds"])
  return isExactId(request?.tabId, TAB_ID_PATTERN) && isCodevalancheDesktopHostUserBrowserBounds(request?.bounds)
}

export function isCodevalancheDesktopHostUserBrowserSetTabVisibilityRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserSetTabVisibilityRequest {
  const request = readExactSerializableRecord(value, ["tabId", "visible"])
  return isExactId(request?.tabId, TAB_ID_PATTERN) && typeof request?.visible === "boolean"
}

export function isCodevalancheDesktopHostUserBrowserCloseTabRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserCloseTabRequest {
  const request = readExactSerializableRecord(value, ["tabId"])
  return isExactId(request?.tabId, TAB_ID_PATTERN)
}

export function isCodevalancheDesktopHostUserBrowserEvalScriptRequest(value: unknown): value is CodevalancheDesktopHostUserBrowserEvalScriptRequest {
  const request = readExactSerializableRecord(value, ["tabId", "script"])
  return isExactId(request?.tabId, TAB_ID_PATTERN)
    && typeof request?.script === "string"
    && request.script.length > 0
    && request.script.length <= MAX_SCRIPT_LENGTH
    && !request.script.includes("\0")
}

function isPlainEventPayload(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isCodevalancheDesktopHostUserBrowserLifecycleResult(value: unknown): value is CodevalancheDesktopHostUserBrowserLifecycleResult {
  const success = readExactSerializableRecord(value, ["ok"])
  if (success?.ok === true) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false && typeof failure.error === "string" && LIFECYCLE_ERRORS.has(failure.error)
}

export function isCodevalancheDesktopHostUserBrowserEvent(value: unknown): value is CodevalancheDesktopHostUserBrowserEvent {
  const type = readExactSerializableRecord(value, ["type", "tabId", "workspaceDigest"])
  if (type?.type === "created" && isExactId(type.tabId, TAB_ID_PATTERN) && isExactId(type.workspaceDigest, WORKSPACE_DIGEST_PATTERN)) return true

  const url = readExactSerializableRecord(value, ["type", "tabId", "url"])
  if ((url?.type === "loadStarted" || url?.type === "loadFinished" || url?.type === "sameDocumentNavigation") && isExactId(url.tabId, TAB_ID_PATTERN) && isBrowserNavigationUrl(url.url)) return true
  if ((url?.type === "navigationDenied" || url?.type === "downloadRefused" || url?.type === "popupDenied") && isExactId(url.tabId, TAB_ID_PATTERN) && isBoundedEventUrl(url.url)) return true
  if (url?.type === "openUrlRequested" && isExactId(url.tabId, TAB_ID_PATTERN) && isBrowserNavigationUrl(url.url) && url.url !== "about:blank") return true

  const permission = readExactSerializableRecord(value, ["type", "tabId", "permissionKind"])
  if (permission?.type === "permissionDenied" && isExactId(permission.tabId, TAB_ID_PATTERN) && Number.isInteger(permission.permissionKind) && (permission.permissionKind as number) >= -2_147_483_648 && (permission.permissionKind as number) <= 2_147_483_647) return true

  const history = readExactSerializableRecord(value, ["type", "tabId", "canGoBack", "canGoForward"])
  if (history?.type === "historyChanged" && isExactId(history.tabId, TAB_ID_PATTERN)
    && typeof history.canGoBack === "boolean" && typeof history.canGoForward === "boolean") return true

  const bounds = readExactSerializableRecord(value, ["type", "tabId", "bounds"])
  if (bounds?.type === "boundsChanged" && isExactId(bounds.tabId, TAB_ID_PATTERN) && isCodevalancheDesktopHostUserBrowserBounds(bounds.bounds)) return true

  const visible = readExactSerializableRecord(value, ["type", "tabId", "visible"])
  if (visible?.type === "visibilityChanged" && isExactId(visible.tabId, TAB_ID_PATTERN) && typeof visible.visible === "boolean") return true

  const inspector = readExactSerializableRecord(value, ["type", "tabId", "payload"])
  if (inspector?.type === "inspector" && isExactId(inspector.tabId, TAB_ID_PATTERN) && isPlainEventPayload(inspector.payload)) return true

  const titled = readExactSerializableRecord(value, ["type", "tabId", "url", "title"])
  if (titled?.type === "titleChanged" && isExactId(titled.tabId, TAB_ID_PATTERN)
    && isBrowserNavigationUrl(titled.url) && titled.url !== "about:blank"
    && typeof titled.title === "string" && titled.title.length > 0 && titled.title.length <= MAX_TITLE_LENGTH
    && !titled.title.includes("\0")) return true

  const closed = readExactSerializableRecord(value, ["type", "tabId"])
  return closed?.type === "closed" && isExactId(closed.tabId, TAB_ID_PATTERN)
}

export const CODEVALANCHE_DESKTOP_HOST_USER_BROWSER_CUTOVER_SCHEMA_IDS = Object.freeze({
  "userBrowser.agent": Object.freeze(["CodevalancheDesktopHostUserBrowserAgentRequest", "CodevalancheDesktopHostUserBrowserAgentResult"]),
  "userBrowser.createTab": Object.freeze(["CodevalancheDesktopHostUserBrowserCreateTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.evalScript": Object.freeze(["CodevalancheDesktopHostUserBrowserEvalScriptRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.navigateTab": Object.freeze(["CodevalancheDesktopHostUserBrowserNavigateTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.traverseHistory": Object.freeze(["CodevalancheDesktopHostUserBrowserTraverseHistoryRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.setTabBounds": Object.freeze(["CodevalancheDesktopHostUserBrowserSetTabBoundsRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.setTabVisibility": Object.freeze(["CodevalancheDesktopHostUserBrowserSetTabVisibilityRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.closeTab": Object.freeze(["CodevalancheDesktopHostUserBrowserCloseTabRequest", "CodevalancheDesktopHostUserBrowserLifecycleResult"]),
  "userBrowser.onUserBrowserEvent": Object.freeze(["CodevalancheDesktopHostUserBrowserSubscribeRequest", "CodevalancheDesktopHostUserBrowserEvent"]),
})
