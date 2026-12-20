import { buildCodevalanchePreviewAnnotationSessionKey } from "./workspacePreviewInspectorProtocol.ts"
import type { CodevalancheWorkspacePreviewSession } from "./workspaceSchemas.ts"

/**
 * Responsive preview viewports.
 *
 * This sizes the preview frame and nothing else. It is not device emulation:
 * there is no touch input, no device pixel ratio, no user-agent, and no
 * browser-engine difference. Every user-facing string here says so, because a
 * "Mobile" button that quietly implied a phone would be a lie the user only
 * discovers after shipping.
 */

export const CODEVALANCHE_PREVIEW_VIEWPORT_DISCLAIMER =
  "Viewport size only - not device, touch, or browser-engine emulation."

const MAX_CODEVALANCHE_PREVIEW_CAPTURE_FIELD_CHARS = 300
const MIN_CODEVALANCHE_PREVIEW_VIEWPORT_SCALE = 0.2

export type CodevalanchePreviewViewportKind = "desktop" | "tablet" | "mobile"
export type CodevalanchePreviewViewportOrientation = "portrait" | "landscape"
export type CodevalanchePreviewDisplayMode = "fit" | "actual"

export type CodevalanchePreviewViewportSize = {
  height: number
  width: number
}

export type CodevalanchePreviewViewportSelection = {
  kind: CodevalanchePreviewViewportKind
  orientation: CodevalanchePreviewViewportOrientation
}

export type CodevalanchePreviewViewportPreset = {
  /** The size the frame gets in its natural orientation. */
  base: CodevalanchePreviewViewportSize
  kind: CodevalanchePreviewViewportKind
  label: string
  /** Rotation is only offered where it changes anything a user cares about. */
  rotatable: boolean
}

export const CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS: readonly [CodevalanchePreviewViewportPreset, ...CodevalanchePreviewViewportPreset[]] = [
  { base: { height: 800, width: 1280 }, kind: "desktop", label: "Desktop", rotatable: false },
  { base: { height: 1024, width: 768 }, kind: "tablet", label: "Tablet", rotatable: true },
  { base: { height: 844, width: 390 }, kind: "mobile", label: "Mobile", rotatable: true },
]

export function createDefaultCodevalanchePreviewViewportSelection(): CodevalanchePreviewViewportSelection {
  return { kind: "desktop", orientation: "portrait" }
}

function getCodevalanchePreviewViewportPreset(kind: CodevalanchePreviewViewportKind) {
  return CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS.find((preset) => preset.kind === kind) ||
    CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS[0]
}

export function isCodevalanchePreviewViewportRotatable(kind: CodevalanchePreviewViewportKind) {
  return getCodevalanchePreviewViewportPreset(kind).rotatable
}

/**
 * Orientation only survives on presets where it means something, so a selection
 * can never report "landscape" for a surface the toolbar refuses to rotate.
 */
export function resolveCodevalanchePreviewViewportSelection(
  kind: CodevalanchePreviewViewportKind,
  orientation: CodevalanchePreviewViewportOrientation,
): CodevalanchePreviewViewportSelection {
  return {
    kind,
    orientation: isCodevalanchePreviewViewportRotatable(kind) ? orientation : "portrait",
  }
}

export function resolveCodevalanchePreviewViewportSize(
  selection: CodevalanchePreviewViewportSelection,
): CodevalanchePreviewViewportSize {
  const preset = getCodevalanchePreviewViewportPreset(selection.kind)
  if (preset.rotatable && selection.orientation === "landscape") {
    return { height: preset.base.width, width: preset.base.height }
  }
  return { ...preset.base }
}

function formatCodevalanchePreviewViewportSize(size: CodevalanchePreviewViewportSize) {
  return `${size.width} x ${size.height}`
}

export function formatCodevalanchePreviewViewportSelection(selection: CodevalanchePreviewViewportSelection) {
  const size = resolveCodevalanchePreviewViewportSize(selection)
  return isCodevalanchePreviewViewportRotatable(selection.kind)
    ? `${formatCodevalanchePreviewViewportSize(size)} (${selection.orientation})`
    : formatCodevalanchePreviewViewportSize(size)
}

/**
 * Fit never enlarges: a viewport smaller than the panel is shown at its real
 * size, so "100%" and "Fit" agree whenever they can.
 */
export function computeCodevalanchePreviewViewportScale(input: {
  available: { height: number; width: number }
  mode: CodevalanchePreviewDisplayMode
  size: CodevalanchePreviewViewportSize
}) {
  if (input.mode === "actual") return 1
  if (input.available.width <= 0 || input.available.height <= 0) return 1
  if (input.size.width <= 0 || input.size.height <= 0) return 1
  const scale = Math.min(
    1,
    input.available.width / input.size.width,
    input.available.height / input.size.height,
  )
  return Math.max(MIN_CODEVALANCHE_PREVIEW_VIEWPORT_SCALE, Number(scale.toFixed(4)))
}

export function serializeCodevalanchePreviewViewportSelection(input: {
  displayMode: CodevalanchePreviewDisplayMode
  selection: CodevalanchePreviewViewportSelection
}) {
  return JSON.stringify({
    displayMode: input.displayMode,
    kind: input.selection.kind,
    orientation: input.selection.orientation,
  })
}

export function parseCodevalanchePreviewViewportSelection(value: string | null | undefined): {
  displayMode: CodevalanchePreviewDisplayMode
  selection: CodevalanchePreviewViewportSelection
} | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    const kind = parsed.kind
    const orientation = parsed.orientation
    const displayMode = parsed.displayMode
    if (kind !== "desktop" && kind !== "tablet" && kind !== "mobile") return null
    if (orientation !== "portrait" && orientation !== "landscape") return null
    return {
      displayMode: displayMode === "actual" ? "actual" : "fit",
      selection: resolveCodevalanchePreviewViewportSelection(kind, orientation),
    }
  } catch {
    return null
  }
}

export type CodevalanchePreviewCaptureEvidence = {
  capturedAt: string
  launchId: string | null
  /** Launch this capture belongs to; a restart invalidates it. */
  launchKey: string
  orientation: CodevalanchePreviewViewportOrientation
  route: string
  selection: CodevalanchePreviewViewportSelection
  sessionStatus: string
  size: CodevalanchePreviewViewportSize
  url: string
  workspaceId: string
}

export function buildCodevalanchePreviewCaptureEvidence(input: {
  capturedAt: string
  displayUrl: string
  selection: CodevalanchePreviewViewportSelection
  session: CodevalancheWorkspacePreviewSession | null | undefined
}): CodevalanchePreviewCaptureEvidence | null {
  const launchKey = buildCodevalanchePreviewAnnotationSessionKey(input.session)
  if (!launchKey || !input.session) return null
  return {
    capturedAt: input.capturedAt,
    launchId: input.session.launchId ?? null,
    launchKey,
    orientation: input.selection.orientation,
    route: resolveCodevalanchePreviewCaptureRoute(input.displayUrl),
    selection: input.selection,
    sessionStatus: input.session.status,
    size: resolveCodevalanchePreviewViewportSize(input.selection),
    url: input.displayUrl,
    workspaceId: input.session.workspaceId,
  }
}

/**
 * A capture describes one launch. Once the preview restarts, the image is of a
 * page that is no longer running, so it is refused rather than re-attributed.
 */
export function isCodevalanchePreviewCaptureCurrent(
  evidence: CodevalanchePreviewCaptureEvidence | null | undefined,
  activeLaunchKey: string | null,
) {
  return Boolean(evidence && activeLaunchKey && evidence.launchKey === activeLaunchKey)
}

export function buildCodevalanchePreviewCaptureSummaryLines(evidence: CodevalanchePreviewCaptureEvidence) {
  return [
    `Viewport: ${formatCodevalanchePreviewViewportSelection(evidence.selection)}`,
    `Route: ${sanitizeCodevalanchePreviewCaptureField(evidence.route)}`,
    `Preview: ${sanitizeCodevalanchePreviewCaptureField(evidence.url)} (session ${
      sanitizeCodevalanchePreviewCaptureField(evidence.sessionStatus)
    })`,
    `Project: ${sanitizeCodevalanchePreviewCaptureField(evidence.workspaceId)}`,
    `Preview launch: ${sanitizeCodevalanchePreviewCaptureField(evidence.launchId || "unpinned launch")}`,
  ]
}

export function buildCodevalanchePreviewCapturePrompt(evidence: CodevalanchePreviewCaptureEvidence) {
  return [
    `Preview capture at ${formatCodevalanchePreviewViewportSelection(evidence.selection)}`,
    ...buildCodevalanchePreviewCaptureSummaryLines(evidence).slice(1),
    `Captured: ${sanitizeCodevalanchePreviewCaptureField(evidence.capturedAt)}`,
    `Note: ${CODEVALANCHE_PREVIEW_VIEWPORT_DISCLAIMER}`,
    "",
    "The attached image is this viewport exactly as the preview rendered it. Use it as visual context for the change requested next.",
  ].join("\n")
}

function resolveCodevalanchePreviewCaptureRoute(url: string) {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/"
  } catch {
    return "/"
  }
}

function sanitizeCodevalanchePreviewCaptureField(value: string) {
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
    .slice(0, MAX_CODEVALANCHE_PREVIEW_CAPTURE_FIELD_CHARS)
}
