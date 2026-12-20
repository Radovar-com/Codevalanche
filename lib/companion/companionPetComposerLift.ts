/**
 * How far the composer-edge pet must climb so it stands ABOVE the band rows.
 *
 * WHY. Between the pinned-ask slot and the composer form the studio stacks the
 * rows that belong to the composer: the voice dock, an agent's band (Accept /
 * Send back / Restart / Reopen), the Coordinator's finished bar, the model
 * notice with its Settings button. The pet stood on the form's own top edge,
 * so on a closed agent window it sat right on the band's Reopen button and
 * swallowed the click (rehearsal 1.1.78.6, t10). The pet already hides for the
 * composer's banner stack and for every blocking ask; for these rows it keeps
 * its place on the right and simply stands on the topmost one instead.
 *
 * THE ROWS are the form's previous siblings, up to and including the pinned-ask
 * slot (`data-codevalanche-composer-blocking-slot`). A form without that slot
 * above it (Vitrina, a preview) has no rows: the lift is 0 and nothing moves.
 */
export const COMPANION_COMPOSER_ROWS_CEILING_SELECTOR = "[data-codevalanche-composer-blocking-slot]"

export function companionComposerBandRows(form: Element): Element[] {
  const rows: Element[] = []
  for (let sibling = form.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
    rows.push(sibling)
    if (sibling.matches(COMPANION_COMPOSER_ROWS_CEILING_SELECTOR)) return rows
  }
  return []
}

/** CSS-pixel distance (as the client rects report it) from the form's top to the topmost visible row's top. */
export function measureCompanionComposerBandLift(form: Element): number {
  const formTop = form.getBoundingClientRect().top
  let top = formTop
  for (const row of companionComposerBandRows(form)) {
    const rect = row.getBoundingClientRect()
    if (rect.height > 0 && rect.width > 0) top = Math.min(top, rect.top)
  }
  return Math.max(0, Math.round(formTop - top))
}
