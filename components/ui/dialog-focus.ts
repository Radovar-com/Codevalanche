/** Visible keyboard stops, including top-level contenteditable controls. */
export function readDialogTabStops(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]',
  )).filter(element => (element.tabIndex >= 0
    || (!element.hasAttribute('tabindex') && element.isContentEditable && !element.parentElement?.isContentEditable))
    && !element.matches(':disabled')
    && !element.closest('[hidden], [inert], [aria-hidden="true"]')
    && element.getClientRects().length > 0
    && getComputedStyle(element).visibility === 'visible')
}
