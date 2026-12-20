import type { CodevalancheWorkspacePreviewSession } from "./workspaceSchemas.ts"

// Restrict the optional React context to presentation fields. Form values and
// arbitrary component state have no place in an annotation.
export const CODEVALANCHE_ANNOTATION_PRESENTATION_PROPS: readonly string[] = [
  "label", "size", "variant", "color", "tone", "shape", "disabled", "loading", "selected",
  "active", "expanded", "orientation", "align", "justify", "direction", "gap", "spacing",
]

export const CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY = "__codevalanchev2PreviewInspector"
const MAX_CODEVALANCHE_PREVIEW_PROMPT_FIELD_LENGTH = 4_000
const MAX_CODEVALANCHE_PREVIEW_ANNOTATION_LABEL_LENGTH = 72
const MAX_CODEVALANCHE_PREVIEW_ANNOTATION_DETAIL_LENGTH = 96
const MAX_CODEVALANCHE_PREVIEW_ANNOTATION_KEY_FIELD_LENGTH = 120

type CodevalanchePreviewInspectorRect = {
  height: number
  left: number
  top: number
  width: number
}

type CodevalanchePreviewInspectorViewport = {
  devicePixelRatio: number
  height: number
  scrollX: number
  scrollY: number
  width: number
}

export type CodevalanchePreviewInspectorStyle = {
  backgroundColor: string | null
  color: string | null
  fontFamily: string | null
  fontSize: string | null
  fontWeight: string | null
  lineHeight: string | null
  // The box and layout values a UI change usually turns on. Optional so
  // evidence captured by an earlier overlay stays valid.
  border?: string | null
  borderRadius?: string | null
  display?: string | null
  gap?: string | null
  margin?: string | null
  padding?: string | null
  textAlign?: string | null
  // 1.1.36, bug 12: the layout values the browser's own inspector leads with.
  position?: string | null
  flexDirection?: string | null
  justifyContent?: string | null
  alignItems?: string | null
  width?: string | null
  height?: string | null
}

/** One of the element's own attributes (class, style and the overlay's markers left out). */
type CodevalanchePreviewInspectorAttribute = { name: string; value: string }

/**
 * Where the page says the element was written (annotation wave 1): a path as
 * the page's framework or source map names it (relative, served or absolute),
 * never checked by the page. The host checks it against the workspace before
 * an agent reads it (`resolveCodevalancheVerifiedPreviewSource`).
 */
export type CodevalanchePreviewInspectorSourceLocation = {
  file: string
  line: number | null
  column: number | null
}

export type CodevalanchePreviewInspectorElementEvidence = {
  ariaLabel: string | null
  className: string | null
  /** 1.1.36, bug 12: the React component it belongs to, when the page keeps names; null otherwise. */
  component?: string | null
  /** 1.1.36, bug 12: its own attributes, a few. Absent from evidence an older overlay captured. */
  attributes?: readonly CodevalanchePreviewInspectorAttribute[]
  /** Annotation wave 1: where the page says it was written; null when it keeps nothing. */
  sourceLocation?: CodevalanchePreviewInspectorSourceLocation | null
  /** Annotation wave 1: the components it sits in, nearest first, the framework's own left out. */
  componentStack?: readonly string[] | null
  /** Annotation wave 1: the nearest component's simple props (text, numbers, switches), a few. */
  props?: readonly CodevalanchePreviewInspectorAttribute[] | null
  /** Annotation wave 2: its parent and its place among the parent's children ("ul.menu, child 2 of 5"). */
  parent?: string | null
  /** Annotation wave 2: the page's errors of the last minute, a few, redacted; the project's own pages only. */
  pageErrors?: readonly string[] | null
  /** Annotation wave 2: requests the server refused in the last minute ("500 /api/cart"); the project's own pages only. */
  failedRequests?: readonly string[] | null
  /** Annotation wave 1: the words the person marked (Alt+drag) inside the element; absent for an element. */
  quote?: string | null
  /**
   * Annotation wave 1: the pick this one moves to its parent or child (the
   * arrow keys). The host puts it in that chip's place, note and all.
   */
  replacesPickId?: string | null
  componentId?: string | null
  id: string | null
  pageRoute: string
  // Echo of the preview launch key the host enabled this overlay with. The host
  // compares it against the launch it is showing now, so evidence captured in a
  // preview that has since restarted fails closed instead of being sent as
  // current.
  previewKey?: string | null
  rect: CodevalanchePreviewInspectorRect
  /**
   * The box the person drew (a press that travelled), in the same viewport
   * pixels as `rect`; absent for a click. The element is the smallest one a
   * person could see under most of it.
   */
  box?: CodevalanchePreviewInspectorRect | null
  /**
   * The overlay's name for this pick. The host hands it back when it asks for
   * the crop and draws the number, so both are of the element as it was
   * picked, not of whatever its selector names once the page has changed.
   */
  pickId?: string | null
  role: string | null
  selector: string
  sourceBinding?: string | null
  /**
   * Never set by this overlay: a crop is rendered only when the host asks for
   * it (`capture_pins`). Typed so evidence from an older overlay is stripped of
   * it before it becomes a chip.
   */
  screenshotDataUrl?: string | null
  style?: CodevalanchePreviewInspectorStyle
  tagName: string
  text: string | null
  viewport: CodevalanchePreviewInspectorViewport
}

/**
 * A number the host asks the overlay to draw on an element: one per chip still
 * waiting in the chat composer (the wire name `set_pins` predates the chips).
 * A marker is a picture, not a control: the chip in the composer is what a
 * person acts on, so the marker announces nothing and takes no clicks.
 */
export type CodevalanchePreviewInspectorPinMarker = {
  id: string
  number: number
  selector: string
  /**
   * The route (path and query) the element was picked on. The overlay draws the
   * marker only while the page is on that route, so a single-page app that
   * changes route without a reload does not number whatever element happens to
   * match. Absent: drawn wherever it matches.
   */
  route?: string | null
  /** The pick it came from (evidence `pickId`): drawn on that element, at its box, while it is in the page. */
  pickId?: string | null
  /**
   * Annotation wave 2: a request already sent. "working" while its turn runs,
   * "done" once it finished; absent while the chip waits in the composer.
   */
  state?: "working" | "done" | null
}

/** One element the host wants a crop of, for the chip it became. */
type CodevalanchePreviewInspectorCaptureTarget = {
  id: string
  selector: string
  /** The route the element was picked on; a page on another route answers with no image. */
  route?: string | null
  /** The pick it came from (evidence `pickId`): the crop is of that moment and that element. */
  pickId?: string | null
}

type CodevalanchePreviewInspectorDiagnostic = {
  category: "hydration" | "react" | "runtime"
  level: "error" | "warning"
  message: string
  source: string | null
}

export type CodevalanchePreviewInspectorFrameMessage =
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "ready"
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "element_hovered" | "element_selected"
    evidence: CodevalanchePreviewInspectorElementEvidence
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "selection_cleared"
  }
  /**
   * Annotation wave 1: where a pick was written, read after the pick from the
   * module's source map (React 19 keeps it only as a stack).
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "element_source"
    pickId: string
    sourceLocation: CodevalanchePreviewInspectorSourceLocation
  }
  /**
   * Annotation wave 1: the note the person wrote beside the element on the
   * page, for every pick it covers (Shift+click puts several under one note).
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "note_saved"
    pickIds: string[]
    /** May be empty when the person only tweaked the element. */
    text: string
    /** Annotation wave 2: what the quick tweaks changed on the page, "from" and "to". */
    tweaks?: CodevalanchePreviewAnnotationTweak[]
  }
  /**
   * Annotation wave 1: the `browser-annotate` chord, pressed while the page
   * has the keyboard. The host switches annotate mode as if the Studio heard it.
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "toggle_annotate"
  }
  /** Annotation wave 1: the overlay's marks are off the screen (`set_quiet`). */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "quiet_ready"
    requestId: string
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "runtime_error"
    /** Native document identity captured when the diagnostic was emitted. */
    documentKey?: string | null
    message: string
    source: string | null
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "preview_diagnostic"
    documentKey?: string | null
    diagnostic: CodevalanchePreviewInspectorDiagnostic
  }
  /**
   * A module of the page's own host was REFUSED to the sandboxed frame's
   * `Origin: null` (a CORS refusal, confirmed by refetching it; a 404 or 500
   * the page shows itself is never reported). This is how a dev server such as
   * Vite 6.0.9+ leaves the preview tab blank; the tab says so (report 15).
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "script_blocked"
    src: string | null
  }
  /**
   * The answer to one `capture_pins` request: one frame per pin, so a crop
   * that is too large for the native relay loses only itself, then a closing
   * frame so the host stops waiting at once instead of at its deadline.
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "pin_screenshot"
    requestId: string
    pinId: string
    dataUrl: string | null
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "pin_screenshots_done"
    requestId: string
  }

type CodevalanchePreviewInspectorHostDisplay = {
  devicePixelRatio: number
  frameScale: number
}

export type CodevalanchePreviewInspectorHostMessage =
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "set_enabled"
    enabled: boolean
    previewKey: string | null
    /** Kept separate from annotation page identity so same-URL reloads differ. */
    documentKey?: string | null
    /**
     * How the host shows the page, so the overlay's hover label stays at the
     * host's UI size: the host's pixel ratio and the scale it draws the page
     * frame at (the preview tab's Fit; 1 for a native tab). Optional: an
     * older host sends none and the label keeps the page's own scale.
     */
    display?: CodevalanchePreviewInspectorHostDisplay
    /**
     * Whether the host will ask for a crop of each pick (Settings > Browser >
     * Annotation screenshots is not "never"). When true the overlay clones the
     * page the moment an element is picked, so the crop is that moment.
     * Optional: an older host sends none and no page is cloned unasked.
     */
    screenshots?: boolean
    /**
     * Annotation wave 1: the note card's words in the person's language, when
     * a note may be written on this page (the project's own pages only: on
     * someone else's site the page's scripts could read it). Absent: no card.
     */
    notes?: { placeholder: string; hint: string; tweaks?: Record<CodevalanchePreviewAnnotationTweakButton, string> | null } | null
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "clear_selection"
  }
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "set_pins"
    pins: CodevalanchePreviewInspectorPinMarker[]
  }
  /**
   * Crops are rendered only when the host asks, honouring the screenshot
   * setting: once, when an element becomes a chip.
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "capture_pins"
    requestId: string
    pins: CodevalanchePreviewInspectorCaptureTarget[]
  }
  /**
   * Annotation wave 1, the real picture: the page hides the overlay's own
   * marks (outlines, numbers, the note when it covers `box`) so the shell's
   * picture of the tab shows the page alone, and says `quiet_ready` once a
   * frame without them is on screen. `quiet: false` shows them again; the
   * page also does so on its own after a moment.
   */
  | {
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true
    type: "set_quiet"
    quiet: boolean
    requestId?: string
    box?: CodevalanchePreviewInspectorRect | null
  }

/**
 * CV-026 (security audit, 17 Oct 2026): the one test every Studio `message`
 * listener applies before reading a frame's data. The sender must BE the frame
 * the listener owns (`event.source`), and its origin must be one a Studio frame
 * can have: the opaque `"null"` of a frame sandboxed without
 * `allow-same-origin` (the preview, the browser tab, the live visual), or the
 * Studio's own origin. A message from any other window or origin is ignored.
 */
export function isCodevalancheOwnFrameMessageEvent(
  event: Pick<MessageEvent, "origin" | "source">,
  frameWindow: Window | null | undefined,
  ownOrigin: string | null = typeof window === "undefined" ? null : window.location.origin,
): boolean {
  if (!frameWindow || event.source !== frameWindow) return false
  return event.origin === "null" || (ownOrigin !== null && ownOrigin !== "null" && event.origin === ownOrigin)
}

export function isCodevalanchePreviewInspectorFrameMessage(
  value: unknown,
): value is CodevalanchePreviewInspectorFrameMessage {
  if (!value || typeof value !== "object") {
    return false
  }

  const candidate = value as Record<string, unknown>
  if (candidate[CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY] !== true) {
    return false
  }

  if (candidate.type === "pin_screenshot") {
    return typeof candidate.requestId === "string" &&
      typeof candidate.pinId === "string" &&
      (candidate.dataUrl === null || typeof candidate.dataUrl === "string")
  }
  if (candidate.type === "pin_screenshots_done") {
    return typeof candidate.requestId === "string"
  }
  if (candidate.type === "note_saved") {
    const tweaks = candidate.tweaks
    const tweaksValid = tweaks === undefined || (Array.isArray(tweaks) && tweaks.length <= 8 && tweaks.every(isCodevalanchePreviewAnnotationTweak))
    return Array.isArray(candidate.pickIds) && candidate.pickIds.length > 0 && candidate.pickIds.length <= 8 &&
      candidate.pickIds.every((pickId) => typeof pickId === "string") &&
      typeof candidate.text === "string" && candidate.text.length <= 2_000 && tweaksValid &&
      (candidate.text.trim().length > 0 || (Array.isArray(tweaks) && tweaks.length > 0))
  }
  if (candidate.type === "quiet_ready") {
    return typeof candidate.requestId === "string" && candidate.requestId.length > 0 && candidate.requestId.length <= 120
  }
  if (candidate.type === "element_source") {
    return typeof candidate.pickId === "string" && isCodevalanchePreviewInspectorSourceLocation(candidate.sourceLocation)
  }
  if (candidate.type === "script_blocked") {
    return candidate.src === null || typeof candidate.src === "string"
  }
  return candidate.type === "ready" ||
    candidate.type === "toggle_annotate" ||
    candidate.type === "element_hovered" ||
    candidate.type === "element_selected" ||
    candidate.type === "selection_cleared" ||
    candidate.type === "runtime_error" ||
    candidate.type === "preview_diagnostic"
}

/** Annotation wave 2: the properties a quick tweak can change, and the buttons that change them. */
export const CODEVALANCHE_PREVIEW_ANNOTATION_TWEAK_PROPERTIES = ["color", "background-color", "font-size", "padding", "border-radius", "text"] as const
export type CodevalanchePreviewAnnotationTweakButton = "color" | "background" | "smaller" | "larger" | "tighter" | "looser" | "squarer" | "rounder" | "text"
export type CodevalanchePreviewAnnotationTweak = {
  property: (typeof CODEVALANCHE_PREVIEW_ANNOTATION_TWEAK_PROPERTIES)[number]
  from: string
  to: string
}

function isCodevalanchePreviewAnnotationTweak(value: unknown): value is CodevalanchePreviewAnnotationTweak {
  if (!value || typeof value !== "object") return false
  const tweak = value as Record<string, unknown>
  return (CODEVALANCHE_PREVIEW_ANNOTATION_TWEAK_PROPERTIES as readonly unknown[]).includes(tweak.property) &&
    typeof tweak.from === "string" && tweak.from.length <= 300 && typeof tweak.to === "string" && tweak.to.length <= 300
}

export function isCodevalanchePreviewInspectorSourceLocation(value: unknown): value is CodevalanchePreviewInspectorSourceLocation {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  const position = (field: unknown) => field === null || (typeof field === "number" && Number.isSafeInteger(field) && field > 0)
  return typeof candidate.file === "string" && candidate.file.length > 0 && candidate.file.length <= 400 &&
    position(candidate.line) && position(candidate.column)
}

export type CodevalanchePreviewAnnotationPreviewSession = Pick<
  CodevalancheWorkspacePreviewSession,
  "status" | "url" | "workspaceId"
> & Partial<Pick<CodevalancheWorkspacePreviewSession, "launchId" | "startedAt">>

/**
 * How the overlay reaches the page. The workspace preview is an iframe the
 * proxy injected the overlay into (postMessage); any other tab is a native
 * child webview the shell evaluates the overlay in (evalScript + event).
 */
type CodevalanchePreviewAnnotationTransport = "preview" | "native"

export type CodevalanchePreviewAnnotationEligibility =
  | { eligible: true; previewKey: string; transport: CodevalanchePreviewAnnotationTransport }
  | { eligible: false; reason: string }

/** The browser tab on screen, as far as annotation cares. */
export type CodevalanchePreviewAnnotationActiveTab = {
  kind: "preview" | "web"
  id: string
  url: string
}

export const CODEVALANCHE_ANNOTATION_OPEN_PAGE_REASON = "Open a page in the browser before annotating."
export const CODEVALANCHE_ANNOTATION_NEEDS_DESKTOP_REASON = "Annotating web pages needs the Codevalanche desktop app."

/**
 * Identity of one annotated native page: the tab and the URL it committed.
 * A navigation changes the key, so pins and evidence from the previous page
 * are recognized as belonging to it rather than replayed against the next.
 */
export function buildCodevalancheNativeAnnotationSessionKey(input: {
  tabId: string
  url: string
}): string | null {
  const trimmedUrl = input.url.trim()
  const tabId = input.tabId.trim()
  if (!tabId || !trimmedUrl || !isCodevalancheHttpUrl(trimmedUrl)) return null
  // Truncating the URL makes distinct pages share annotation state.
  return [
    "native",
    sanitizeCodevalanchePreviewAnnotationKeyField(tabId),
    sanitizeCodevalanchePreviewAnnotationKeyField(trimmedUrl, Number.POSITIVE_INFINITY),
  ].join("|")
}

/**
 * Identity of one preview launch. A restart changes the launch id (or the start
 * time and port when launch ids are off), so evidence captured before the
 * restart can be recognized as stale instead of being replayed against the new
 * preview.
 */
export function buildCodevalanchePreviewAnnotationSessionKey(
  session: CodevalanchePreviewAnnotationPreviewSession | null | undefined,
): string | null {
  if (!session || session.status !== "running" || !session.url) return null
  const origin = resolveCodevalanchePreviewOrigin(session.url)
  if (!origin) return null
  const launch = session.launchId || session.startedAt || "unpinned-launch"
  return [session.workspaceId, launch, origin]
    .map((part) => sanitizeCodevalanchePreviewAnnotationKeyField(part))
    .join("|")
}

const CODEVALANCHE_NATIVE_ANNOTATION_KEY_PREFIX = "native|"

/** Native keys are native|tab|url. The cv2- tab prefix matches secondSignInTabId
 * and WorkspaceProfile::for_tab. Never infer the session from the URL or page. */
export function nativeAnnotationSessionNumber(previewKey: string | null | undefined): 1 | 2 | null {
  if (!previewKey?.startsWith(CODEVALANCHE_NATIVE_ANNOTATION_KEY_PREFIX)) return null
  return previewKey.startsWith("native|cv2-") ? 2 : 1
}

/**
 * Tabs can share a page's pins and duplicate detection only within one browser
 * session. Keep the primary identity and the preview launch key unchanged.
 */
export function resolveCodevalanchePreviewAnnotationPageIdentity(
  previewKey: string | null | undefined,
): string | null {
  if (!previewKey) return null
  const session = nativeAnnotationSessionNumber(previewKey)
  if (!session) return previewKey
  const rest = previewKey.slice(CODEVALANCHE_NATIVE_ANNOTATION_KEY_PREFIX.length)
  const separator = rest.indexOf("|")
  if (separator === -1) return previewKey
  const url = rest.slice(separator + 1)
  return session === 2 ? `native|2|${url}` : `native|${url}`
}

/**
 * Whose page an annotation is about (owner decision 2026-09-23: annotate works
 * on any page, "exactly like in Claude"). The project's preview (no page URL)
 * and a page served from this computer (a dev server of the workspace) are the
 * project, and the agent is asked to change the workspace. Any other site is
 * framed neutrally: the agent gets the page, the element and the note, and does
 * what the note asks. An address that does not parse is not assumed local.
 */
export type CodevalancheAnnotationPageScope = "workspace" | "external"

export function resolveCodevalancheAnnotationPageScope(pageUrl: string | null | undefined): CodevalancheAnnotationPageScope {
  const trimmed = pageUrl?.trim()
  if (!trimmed) return "workspace"
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase()
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "[::1]" ||
      hostname === "::1" ||
      hostname === "0.0.0.0" ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    ) {
      return "workspace"
    }
  } catch {
    return "external"
  }
  return "external"
}

/**
 * Annotation works on whatever page the browser is showing (owner decision
 * 2026-09-09: "permitem annotate pe orice website"). The workspace preview
 * keeps its launch identity as the session key; a native tab is keyed on the
 * tab and the URL it is on. The refusal carries the next step the user can
 * take.
 *
 * `activeTab` is the tab on screen. Callers that ask the older question
 * "is the frame on screen the running preview" (viewport capture) leave it
 * undefined and get the preview-only rules.
 */
export function resolveCodevalanchePreviewAnnotationEligibility(input: {
  browserUrl: string
  inspectorEnabled: boolean
  previewSession: CodevalanchePreviewAnnotationPreviewSession | null | undefined
  activeTab?: CodevalanchePreviewAnnotationActiveTab | null
  /** True when the shell can run script in native tabs (`userBrowser.evalScript`). */
  nativeTransportAvailable?: boolean
}): CodevalanchePreviewAnnotationEligibility {
  if (!input.inspectorEnabled) {
    return { eligible: false, reason: "Annotate is turned off in this build." }
  }
  if (input.activeTab === null) {
    return { eligible: false, reason: CODEVALANCHE_ANNOTATION_OPEN_PAGE_REASON }
  }
  if (input.activeTab && input.activeTab.kind === "web") {
    const nativeKey = buildCodevalancheNativeAnnotationSessionKey({
      tabId: input.activeTab.id,
      url: input.activeTab.url,
    })
    if (!nativeKey) {
      return { eligible: false, reason: CODEVALANCHE_ANNOTATION_OPEN_PAGE_REASON }
    }
    if (!input.nativeTransportAvailable) {
      return { eligible: false, reason: CODEVALANCHE_ANNOTATION_NEEDS_DESKTOP_REASON }
    }
    return { eligible: true, previewKey: nativeKey, transport: "native" }
  }
  const previewKey = buildCodevalanchePreviewAnnotationSessionKey(input.previewSession)
  if (!previewKey || !input.previewSession?.url) {
    return { eligible: false, reason: "Start the workspace preview before annotating." }
  }
  const browserOrigin = resolveCodevalanchePreviewOrigin(input.browserUrl)
  if (!browserOrigin) {
    return { eligible: false, reason: "Open the workspace preview before annotating." }
  }
  if (!isCodevalanchePreviewLocalOrigin(browserOrigin)) {
    return { eligible: false, reason: "Annotate works on the local workspace preview, not external sites." }
  }
  if (browserOrigin !== resolveCodevalanchePreviewOrigin(input.previewSession.url)) {
    return { eligible: false, reason: "Go back to the running workspace preview to annotate it." }
  }
  return { eligible: true, previewKey, transport: "preview" }
}

export type CodevalanchePreviewAnnotationTarget = {
  detail: string
  label: string
}

/**
 * What the composer says it is attached to. Element identity the user can
 * recognize on the page - never the selector, class list, or computed style
 * that belong in the agent's evidence.
 */
export function formatCodevalanchePreviewAnnotationTarget(
  evidence: Pick<
    CodevalanchePreviewInspectorElementEvidence,
    "ariaLabel" | "id" | "pageRoute" | "tagName" | "text"
  > & Pick<Partial<CodevalanchePreviewInspectorElementEvidence>, "quote">,
): CodevalanchePreviewAnnotationTarget {
  const tagName = sanitizeCodevalanchePreviewPromptField(evidence.tagName).toLowerCase() || "element"
  // Marked words (Alt+drag) are what the person points at, ahead of the element's own text.
  const name = sanitizeCodevalanchePreviewPromptField(evidence.quote) ||
    sanitizeCodevalanchePreviewPromptField(evidence.text) ||
    sanitizeCodevalanchePreviewPromptField(evidence.ariaLabel) ||
    (evidence.id ? `#${sanitizeCodevalanchePreviewPromptField(evidence.id)}` : "")
  const label = name
    ? `${tagName} "${truncateCodevalanchePreviewAnnotationField(name, MAX_CODEVALANCHE_PREVIEW_ANNOTATION_LABEL_LENGTH - tagName.length - 3)}"`
    : tagName
  return {
    detail: truncateCodevalanchePreviewAnnotationField(
      sanitizeCodevalanchePreviewPromptField(evidence.pageRoute) || "/",
      MAX_CODEVALANCHE_PREVIEW_ANNOTATION_DETAIL_LENGTH,
    ),
    label: truncateCodevalanchePreviewAnnotationField(label, MAX_CODEVALANCHE_PREVIEW_ANNOTATION_LABEL_LENGTH),
  }
}

/**
 * Where the element sat when it was picked, in CSS pixels of the page's own
 * viewport, written as `getBoundingClientRect()` names it: data, no sentence.
 */
export function formatCodevalanchePreviewAnnotationBox(
  evidence: Pick<CodevalanchePreviewInspectorElementEvidence, "rect">,
) {
  const rect = evidence.rect
  return `x=${Math.round(rect.left)}, y=${Math.round(rect.top)}, width=${Math.round(rect.width)}, height=${Math.round(rect.height)}`
}

/** The page's viewport when the element was picked, in CSS pixels. */
export function formatCodevalanchePreviewAnnotationViewport(
  evidence: Pick<CodevalanchePreviewInspectorElementEvidence, "viewport">,
) {
  return `${Math.round(evidence.viewport.width)}x${Math.round(evidence.viewport.height)}`
}

/** A chip's picture as its turn names it: `- image: annotation-<n>`. */
const CODEVALANCHE_PREVIEW_ANNOTATION_IMAGE_LINE = /^- image: annotation-\d{1,2}$/

/**
 * The prompt is written before the send path knows whether the chosen model
 * can receive images. When the pictures are dropped, the lines naming them go
 * with them, and nothing is said in their place (#160, owner law "100%
 * natural"): the turn carries the person's words and the element data, never
 * a sentence of Codevalanche's. A turn from before #160 loses its
 * `Visual context:` line the same way.
 */
export function applyCodevalanchePreviewAnnotationImageOmission(prompt: string) {
  return prompt
    .split("\n")
    .filter((line) => !CODEVALANCHE_PREVIEW_ANNOTATION_IMAGE_LINE.test(line) && !/^Visual context:/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()
}

function resolveCodevalanchePreviewOrigin(value: string | null | undefined) {
  const trimmed = value?.trim()
  if (!trimmed) return null
  try {
    return new URL(trimmed).origin
  } catch {
    return null
  }
}

function isCodevalancheHttpUrl(value: string) {
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0
  } catch {
    return false
  }
}

function isCodevalanchePreviewLocalOrigin(origin: string) {
  try {
    const url = new URL(origin)
    const hostname = url.hostname.toLowerCase()
    return url.protocol === "http:" &&
      (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]")
  } catch {
    return false
  }
}

function sanitizeCodevalanchePreviewAnnotationKeyField(value: string, maxLength = MAX_CODEVALANCHE_PREVIEW_ANNOTATION_KEY_FIELD_LENGTH) {
  return Array.from(value, (character) => (character === "|" ? "/" : character))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
}

function truncateCodevalanchePreviewAnnotationField(value: string, maxLength: number) {
  const limit = Math.max(8, maxLength)
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function sanitizeCodevalanchePreviewPromptField(value: string | null | undefined) {
  return Array.from(value || "", (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 ||
      (codePoint >= 127 && codePoint <= 159) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
      ? " "
      : character
  }).join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CODEVALANCHE_PREVIEW_PROMPT_FIELD_LENGTH)
}
