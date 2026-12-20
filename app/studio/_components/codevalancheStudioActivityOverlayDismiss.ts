/**
 * How a key closes the Activity overlay (the checklist icon, top right).
 *
 * Q8 (QA night, 25 Sep 2026, 0.2.7811): Escape did not close it, while every
 * other popover closes on Escape. The overlay listened on the document in the
 * bubble phase, the LAST place a key arrives: any handler on the way that
 * stopped the key (a text field's own keydown, a layer's dismiss logic) kept
 * it from the overlay. It now listens on the window in the capture phase, the
 * FIRST place a key arrives, as the dismiss layers of the other popovers do.
 * RETIRED HERE: `document.addEventListener("keydown", closeOnEscape)`.
 *
 * The overlay's own quick menu (the module switches, a Radix menu portalled
 * out of the overlay and marked `data-codevalanche-activity-portal`) is a
 * layer above it: while that menu is open, Escape belongs to the menu, and a
 * second Escape then closes the overlay — the order nested popovers keep.
 * When the focus was inside the overlay, it goes back to the control that
 * opened it.
 */
import { cancelCodevalancheActivityEdit } from './codevalancheStudioActivityEditAuthority.ts'

export const CODEVALANCHE_ACTIVITY_OVERLAY_PORTAL_SELECTOR = "[data-codevalanche-activity-portal]"

type OverlayDocument = {
  querySelector(selector: string): unknown
  readonly activeElement: unknown
}

export function shouldCloseCodevalancheActivityOverlayOnKey(
  event: Pick<KeyboardEvent, "key"> & { readonly isComposing?: boolean },
  document: Pick<OverlayDocument, "querySelector">,
): boolean {
  if (event.key !== "Escape" || event.isComposing === true) return false
  return !document.querySelector(CODEVALANCHE_ACTIVITY_OVERLAY_PORTAL_SELECTOR)
}

/** Installs the overlay's Escape handling while it is open; returns the uninstaller. */
export function installCodevalancheActivityOverlayEscape(input: {
  window: Pick<Window, "addEventListener" | "removeEventListener">
  document: OverlayDocument
  /** The overlay's own element, to tell whether the focus was inside it. */
  panel: () => { contains(node: never): boolean } | null
  onClose: () => void
  /** Puts the focus back on the control that opened the overlay. */
  restoreFocus: () => void
}): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!shouldCloseCodevalancheActivityOverlayOnKey(event, input.document)) return
    event.preventDefault()
    const focusWasInside = Boolean(input.panel()?.contains(input.document.activeElement as never))
    if (focusWasInside) cancelCodevalancheActivityEdit(input.document.activeElement)
    input.onClose()
    if (focusWasInside) input.restoreFocus()
  }
  input.window.addEventListener("keydown", onKeyDown as EventListener, true)
  return () => input.window.removeEventListener("keydown", onKeyDown as EventListener, true)
}
