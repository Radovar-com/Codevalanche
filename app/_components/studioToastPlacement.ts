/**
 * Where a studio notice (toast) sits: inside the conversation column.
 *
 * Measured on 0.2.7793, 2026-09-23: with the Browser side panel open, the
 * composer's notice "Your earlier messages are paused. Press Retry to send
 * them in order." read "Your…". The Browser panel is an embedded web view
 * layered ABOVE the page, so any part of a notice that reaches into its area
 * cannot be seen at all, whatever its z-index.
 *
 * RETIRED HERE: the viewport-centred toaster (Sonner's `bottom-center`, left
 * 50% of the window) with a 430 px notice on a 356 px list, one line, cut with
 * an ellipsis. The notice is now centred on the conversation column, never
 * wider than that column less a 16 px gutter on each side, and its text wraps.
 * `SonnerToastHost` is the one place notices are positioned; this module is
 * the arithmetic it uses, kept free of React so it can be tested alone.
 */

/** The attribute the conversation column carries so the toaster can find it. */
export const STUDIO_TOAST_BOUNDS_ATTRIBUTE = "data-studio-toast-bounds"

export const STUDIO_TOAST_MAX_WIDTH_PX = 430
export const STUDIO_TOAST_GUTTER_PX = 16

/**
 * At or below this width Sonner switches to its own full-width phone layout
 * (`@media (max-width: 600px)`), which already stays on screen; the column
 * placement is not applied there.
 */
const STUDIO_TOAST_PHONE_LAYOUT_MAX_VIEWPORT_PX = 600

export type StudioToastBounds = { readonly left: number; readonly width: number }

export type StudioToastPlacement = { readonly centerX: number; readonly width: number }

export function resolveStudioToastPlacement(input: {
  readonly bounds: StudioToastBounds | null
  readonly viewportWidth: number
}): StudioToastPlacement | null {
  const bounds = input.bounds
  if (!bounds || !Number.isFinite(bounds.left) || !Number.isFinite(bounds.width) || bounds.width <= 0) return null
  if (!(input.viewportWidth > STUDIO_TOAST_PHONE_LAYOUT_MAX_VIEWPORT_PX)) return null
  const width = Math.max(0, Math.min(STUDIO_TOAST_MAX_WIDTH_PX, bounds.width - 2 * STUDIO_TOAST_GUTTER_PX))
  return {
    centerX: Math.round(bounds.left + bounds.width / 2),
    width: Math.floor(width),
  }
}

/** The fallback width when no conversation column is on screen: today's notice width. */
const STUDIO_TOAST_DEFAULT_WIDTH = `min(92vw, ${STUDIO_TOAST_MAX_WIDTH_PX}px)`

/**
 * The toaster's inline style. Sonner centres its list with `left: 50%` and a
 * `-50%` translate, and sizes it with `--width`; both are replaced here, and
 * the notice fills the list (`w-full`) so the two can never disagree again.
 */
export function buildStudioToasterStyle(placement: StudioToastPlacement | null): Record<string, string> {
  if (!placement) return { "--width": STUDIO_TOAST_DEFAULT_WIDTH }
  return { left: `${placement.centerX}px`, "--width": `${placement.width}px` }
}

type StudioToastBoundsCandidate = {
  contains(other: unknown): boolean
  getBoundingClientRect(): { left: number; width: number }
}

/**
 * The conversation column a notice belongs to: the one holding focus when
 * several are mounted, otherwise the first one with a width.
 */
export function pickStudioToastBoundsElement<Candidate extends StudioToastBoundsCandidate>(
  candidates: readonly Candidate[],
  activeElement: unknown,
): Candidate | null {
  const visible = candidates.filter((candidate) => candidate.getBoundingClientRect().width > 0)
  return visible.find((candidate) => activeElement != null && candidate.contains(activeElement))
    ?? visible[0]
    ?? null
}
