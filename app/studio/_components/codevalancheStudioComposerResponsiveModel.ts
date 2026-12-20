/**
 * Composer footer layout, decided from the composer form's own width.
 *
 * The run bar under the editor holds, left to right: the project chip, the
 * permission chip (shield, mode name, chevron), and on the right the context
 * meter, the model picker and the send controls. Every control keeps its
 * 32 px hit target and the bar never wraps. When the form gets narrower than
 * 430 px the permission chip drops its mode name (the name stays its
 * accessible label and title) and the project chip shows its icon only, so
 * the model picker keeps room for a readable, truncated name. That is the only
 * change of presentation: above 430 px the bar is the full one.
 *
 * Maintainer, 25 Nov 2026: the earlier 620 px step was written on the
 * form and read by nothing, so it is gone; the previous thresholds are kept
 * under docs/archive/2026-11-25-composer-footer-breakpoints.
 */
export type CodevalancheStudioComposerResponsiveLayout = "expanded" | "narrow"

export const CODEVALANCHE_STUDIO_COMPOSER_NARROW_BREAKPOINT_PX = 430

export function resolveCodevalancheStudioComposerResponsiveLayout(
  width: number,
): CodevalancheStudioComposerResponsiveLayout {
  if (!Number.isFinite(width) || width <= 0) {
    return "expanded"
  }
  return width < CODEVALANCHE_STUDIO_COMPOSER_NARROW_BREAKPOINT_PX ? "narrow" : "expanded"
}
