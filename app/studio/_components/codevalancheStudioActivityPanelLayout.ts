export type CodevalancheStudioActivityPanelLayout = Readonly<{
  top: number
  right: number
  maxHeight: number
  maxWidth: number
}>

export const CODEVALANCHE_STUDIO_ACTIVITY_PANEL_MAX_WIDTH_PX = 308

export function resolveCodevalancheStudioActivityPanelLayout(input: {
  anchor: Readonly<{ bottom: number; right: number }>
  viewport: Readonly<{ height: number; width: number }>
  paneWidth?: number
}): CodevalancheStudioActivityPanelLayout {
  const { height, width } = input.viewport
  const top = Math.max(8, Math.min(Math.round(input.anchor.bottom + 6), height - 12 - 72))
  const preferredRight = Math.max(12, Math.round(width - input.anchor.right))
  const largestRightWithUsablePanel = Math.max(8, width - 160 - 8)
  const right = Math.min(preferredRight, largestRightWithUsablePanel)
  const paneWidth = input.paneWidth ?? width
  const preferredWidth = Math.max(212, Math.round(paneWidth * 0.38))

  return {
    top,
    right,
    maxHeight: Math.max(0, Math.min(height - top - 12, Math.floor(height * 0.72))),
    maxWidth: Math.min(
      CODEVALANCHE_STUDIO_ACTIVITY_PANEL_MAX_WIDTH_PX,
      preferredWidth,
      Math.max(0, paneWidth - 8),
      Math.max(0, width - right - 8),
    ),
  }
}
