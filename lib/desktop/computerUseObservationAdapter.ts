import type {
  CodevalancheComputerUseAccessibilityState,
  CodevalancheComputerUseObservation,
  CodevalancheComputerUseScreenshot,
} from "./codevalancheDesktopComputerUseProtocol.ts"

export type ComputerUseObservationProjection = Readonly<{
  observationId: string
  targetId: string
  capturedAtMs: number
  ageMs: number
  screenshot: CodevalancheComputerUseScreenshot | null
  accessibility: CodevalancheComputerUseAccessibilityState | null
  channelErrors: Readonly<{ screenshot?: "unavailable" | "invalid"; accessibility?: "unavailable" | "invalid" }>
}>

/** Projects already captured data. It never admits, captures, invokes AX or changes policy. */
export function projectComputerUseObservation(
  observation: CodevalancheComputerUseObservation | null,
  expectedTargetId: string | null,
  options: Readonly<{ includeScreenshot?: boolean; includeAccessibility?: boolean; nowMs?: number }> = {},
): ComputerUseObservationProjection | null {
  if (!observation || !expectedTargetId || observation.targetId !== expectedTargetId
    || typeof observation.id !== "string" || !observation.id
    || !Number.isFinite(observation.capturedAtMs) || observation.capturedAtMs < 0 || observation.capturedAtMs > 8_640_000_000_000_000) return null
  const channelErrors: { screenshot?: "unavailable" | "invalid"; accessibility?: "unavailable" | "invalid" } = {}
  let screenshot: CodevalancheComputerUseScreenshot | null = null
  let accessibility: CodevalancheComputerUseAccessibilityState | null = null
  if (options.includeScreenshot !== false) {
    const image = observation.screenshot
    if (!image) channelErrors.screenshot = "unavailable"
    else if (!validScreenshot(image)) channelErrors.screenshot = "invalid"
    else screenshot = { id: image.id, mimeType: image.mimeType, dataBase64: image.dataBase64,
      width: image.width, height: image.height, originX: image.originX, originY: image.originY, scaleFactor: image.scaleFactor }
  }
  if (options.includeAccessibility !== false) {
    const ax = observation.accessibility
    if (!ax) channelErrors.accessibility = "unavailable"
    else if (typeof ax.tree !== "string"
      || !(ax.focusedElement === null || typeof ax.focusedElement === "string")
      || !(ax.selectedText === null || typeof ax.selectedText === "string")) channelErrors.accessibility = "invalid"
    else accessibility = { tree: ax.tree, focusedElement: ax.focusedElement, selectedText: ax.selectedText }
  }
  const suppliedNow = options.nowMs ?? Date.now()
  const now = Number.isFinite(suppliedNow) ? suppliedNow : observation.capturedAtMs
  return {
    observationId: observation.id,
    targetId: observation.targetId,
    capturedAtMs: observation.capturedAtMs,
    ageMs: Math.max(0, now - observation.capturedAtMs),
    screenshot,
    accessibility,
    channelErrors,
  }
}

function validScreenshot(value: CodevalancheComputerUseScreenshot): boolean {
  return typeof value.id === "string" && value.id.length > 0
    && (value.mimeType === "image/png" || value.mimeType === "image/jpeg")
    && typeof value.dataBase64 === "string" && value.dataBase64.length > 0
    && Number.isSafeInteger(value.width) && value.width > 0
    && Number.isSafeInteger(value.height) && value.height > 0
    && Number.isFinite(value.originX) && Number.isFinite(value.originY)
    && Number.isFinite(value.scaleFactor) && value.scaleFactor > 0
}
