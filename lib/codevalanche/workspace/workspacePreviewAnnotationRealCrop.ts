/** A box in page pixels, as the overlay measures it. */
type CodevalanchePreviewInspectorRect = { left: number; top: number; width: number; height: number }
type CodevalanchePreviewInspectorViewport = { width: number; height: number }

/**
 * Annotation wave 1 (Maintainer, 17 Dec 2026): the chip's picture is the page's own
 * pixels, cut out of the shell's picture of the tab, instead of the page
 * redrawn from a copy of its DOM (which lost canvases, videos, outside
 * images and anything that took longer than its deadline).
 */

/** Room around the element, in page pixels: enough to see where it sits, never the note below it (8 px away). */
export const CODEVALANCHE_ANNOTATION_REAL_CROP_PADDING = 6
/** The longest edge a chip's picture keeps; a whole-page box is scaled down to it. */
export const CODEVALANCHE_ANNOTATION_REAL_CROP_MAX_EDGE = 1600

export type CodevalancheAnnotationRealCropBox = { x: number; y: number; width: number; height: number; scale: number }

/**
 * Where the element is in the tab's picture, in that picture's pixels. The
 * shell may have scaled its picture down (a big screen), so the scale comes
 * from the picture's width against the page's own. Null when nothing of the
 * element is inside the picture.
 */
export function resolveCodevalancheAnnotationRealCropBox(input: {
  rect: CodevalanchePreviewInspectorRect
  viewport: Pick<CodevalanchePreviewInspectorViewport, "width" | "height">
  imageWidth: number
  imageHeight: number
  padding?: number
}): CodevalancheAnnotationRealCropBox | null {
  const { rect, viewport, imageWidth, imageHeight } = input
  if (!(viewport.width > 0) || !(imageWidth > 0) || !(imageHeight > 0)) return null
  const scale = imageWidth / viewport.width
  const padding = input.padding ?? CODEVALANCHE_ANNOTATION_REAL_CROP_PADDING
  const left = Math.max(0, Math.floor((rect.left - padding) * scale))
  const top = Math.max(0, Math.floor((rect.top - padding) * scale))
  const right = Math.min(imageWidth, Math.ceil((rect.left + rect.width + padding) * scale))
  const bottom = Math.min(imageHeight, Math.ceil((rect.top + rect.height + padding) * scale))
  if (right - left < 2 || bottom - top < 2) return null
  return { x: left, y: top, width: right - left, height: bottom - top, scale }
}

/** The element cut out of the tab's picture, as a PNG data URL; null when the picture cannot be read. */
export async function cropCodevalancheAnnotationRealPicture(input: {
  frame: string
  rect: CodevalanchePreviewInspectorRect
  viewport: Pick<CodevalanchePreviewInspectorViewport, "width" | "height">
}): Promise<string | null> {
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") return null
  const blob = await (await fetch(input.frame)).blob()
  const bitmap = await createImageBitmap(blob)
  try {
    const box = resolveCodevalancheAnnotationRealCropBox({ rect: input.rect, viewport: input.viewport, imageWidth: bitmap.width, imageHeight: bitmap.height })
    if (!box) return null
    const shrink = Math.min(1, CODEVALANCHE_ANNOTATION_REAL_CROP_MAX_EDGE / Math.max(box.width, box.height))
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(box.width * shrink))
    canvas.height = Math.max(1, Math.round(box.height * shrink))
    const context = canvas.getContext("2d")
    if (!context) return null
    context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL("image/png")
  } finally {
    bitmap.close()
  }
}
