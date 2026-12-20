"use client"

/**
 * The keyboard contract every modal dialog in the studio owes a user.
 *
 * WHAT WAS MEASURED. Seven elements in app/ carry `role="dialog"`. Three of
 * them also declare `aria-modal="true"`, which is a promise to a screen reader
 * that everything behind them does not exist. Exactly one -- the login modal --
 * kept that promise, with a focus trap hand-rolled inline. The other two, the
 * About dialog in the title bar and the chat attachment preview, moved no
 * focus when they opened, trapped nothing, closed on no key, and restored
 * nothing when they shut. Opening the attachment preview from the keyboard put
 * a user in front of a picture they could not see, with focus still on the
 * thumbnail underneath and Tab walking off into a page the dialog had just
 * told the screen reader was gone.
 *
 * WHY THE DECISIONS ARE PURE. Tab arithmetic wraps, and wrapping is where the
 * off-by-ones live. The choice of "which control does this key focus" is a
 * function of a key and a count here, exhaustively testable without a browser;
 * the DOM adapter below is small enough to read in one sitting.
 *
 * WHY ESCAPE IS HANDLED ON THE DIALOG AND NOT ON THE WINDOW. A window-level
 * listener has to know about every other dialog to decide whether the press
 * was meant for it. A handler on the dialog node only ever sees presses from
 * focus that is already inside that dialog, so two stacked dialogs close
 * innermost-first with no registry and no ordering rule. The cost is stated
 * plainly: focus that has crossed into a nested `<iframe>` is beyond this
 * handler's reach, and the attachment preview's PDF pane is such an iframe.
 */

import { useCallback, useEffect, useRef } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react"

/**
 * What counts as a stop inside a dialog.
 *
 * `[tabindex="-1"]` is excluded on purpose: it marks the elements a script
 * focuses deliberately -- the dialog container itself, a roving list's resting
 * rows -- and a trap that cycled through them would strand a user on things
 * Tab is not supposed to reach.
 */
const CODEVALANCHE_DIALOG_FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ")

function readDialogTabStops(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(CODEVALANCHE_DIALOG_FOCUSABLE_SELECTOR))
    .filter((element) => (element.tabIndex >= 0
      || (!element.hasAttribute("tabindex") && element.isContentEditable && !element.parentElement?.isContentEditable))
      && !element.matches(":disabled")
      && !element.closest("[hidden], [inert], [aria-hidden='true']")
      && element.getClientRects().length > 0
      && getComputedStyle(element).visibility === "visible")
}

/**
 * The index Tab should move to inside a modal, or null when the key is not
 * ours.
 *
 * THIS ONE WRAPS, and the wrap is the whole point -- it is what makes the
 * dialog modal for a keyboard rather than only for a screen reader. That is
 * the opposite of the sidebar's roving list, which deliberately stops at its
 * ends because a list has ends a user can feel; a modal has no outside to
 * arrive at while it is open.
 *
 * `activeIndex` is -1 when focus is not on any of the dialog's own stops --
 * after a click on the backdrop, say, which sends focus to the body. Tab then
 * re-enters at the top and Shift+Tab at the bottom, so a stray click cannot
 * quietly cost a user the trap.
 */
export function resolveCodevalancheDialogTabTarget(input: {
  key: string
  shiftKey: boolean
  focusableCount: number
  activeIndex: number
}): number | null {
  const { key, shiftKey, focusableCount, activeIndex } = input
  if (key !== "Tab") return null
  if (focusableCount <= 0) return null
  const last = focusableCount - 1
  if (activeIndex < 0) return shiftKey ? last : 0
  if (shiftKey) return activeIndex <= 0 ? last : activeIndex - 1
  return activeIndex >= last ? 0 : activeIndex + 1
}

/**
 * Whether a press should close the dialog.
 *
 * A press something else already handled is left alone: a model picker open
 * inside a dialog closes itself on Escape, and the dialog must not take the
 * same press as a second instruction and vanish underneath the menu.
 */
export function isCodevalancheDialogDismissEvent(input: {
  key: string
  defaultPrevented: boolean
}): boolean {
  if (input.defaultPrevented) return false
  return input.key === "Escape"
}

/** A dialog stop as this module needs to see it; tests supply plain objects. */
export type CodevalancheDialogFocusable = {
  isFocused: boolean
  focus: () => void
}

/**
 * Moves focus for one Tab press and reports the index it landed on, or null
 * when the press was not consumed and belongs to the page.
 */
export function moveCodevalancheDialogTabFocus(input: {
  key: string
  shiftKey: boolean
  focusables: CodevalancheDialogFocusable[]
}): number | null {
  const { key, shiftKey, focusables } = input
  const target = resolveCodevalancheDialogTabTarget({
    key,
    shiftKey,
    focusableCount: focusables.length,
    activeIndex: focusables.findIndex((entry) => entry.isFocused),
  })
  if (target === null) return null
  const next = focusables[target]
  if (!next) return null
  next.focus()
  return target
}

/**
 * Where focus should go the moment a dialog opens.
 *
 * A dialog with nothing tabbable in it -- a progress dialog, a preview with
 * only an image -- still has to take focus, or the screen reader keeps reading
 * the page behind and the user is never told the dialog opened. It takes it on
 * the container, which is where the dialog's own label lives.
 */
export function resolveCodevalancheDialogInitialFocus(input: {
  focusableCount: number
}): "first-focusable" | "dialog" {
  return input.focusableCount > 0 ? "first-focusable" : "dialog"
}

/**
 * Whether focus should be handed back to the element that opened the dialog.
 *
 * The connectedness check is not defensive noise. Dialogs in this app delete
 * things -- the archive confirm, a conversation's row menu -- and the control
 * that opened one is routinely gone by the time it closes. Calling focus() on
 * a detached node silently drops focus to the body, which is the same "focus
 * went nowhere" bug the trap exists to prevent, arriving by the back door.
 */
export function shouldRestoreCodevalancheDialogFocus(input: {
  hasOpener: boolean
  openerIsConnected: boolean
}): boolean {
  return input.hasOpener && input.openerIsConnected
}

/**
 * Wires the contract above onto one dialog element.
 *
 * Returns a ref to put on the node that carries `role="dialog"` -- not on the
 * backdrop -- and a key handler for the same node. `open` is a parameter
 * rather than a condition around the call so a dialog that early-returns null
 * when shut can still obey the rules of hooks.
 */
export function useCodevalancheModalDialogFocus<ElementType extends HTMLElement = HTMLElement>(input: {
  open: boolean
  onClose: () => void
}): {
  dialogRef: RefObject<ElementType | null>
  onKeyDown: (event: ReactKeyboardEvent<ElementType>) => void
} {
  const dialogRef = useRef<ElementType | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const { open } = input

  useEffect(() => {
    if (!open) return
    if (typeof document === "undefined") return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    openerRef.current = opener

    const node = dialogRef.current
    if (node) {
      const focusables = readDialogTabStops(node)
      if (resolveCodevalancheDialogInitialFocus({ focusableCount: focusables.length }) === "first-focusable") {
        focusables[0]?.focus()
      } else {
        if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1")
        node.focus()
      }
    }

    return () => {
      const target = openerRef.current
      openerRef.current = null
      if (shouldRestoreCodevalancheDialogFocus({
        hasOpener: Boolean(target),
        openerIsConnected: Boolean(target?.isConnected),
      })) {
        target?.focus()
      }
    }
  }, [open])

  const onClose = input.onClose
  const onKeyDown = useCallback((event: ReactKeyboardEvent<ElementType>) => {
    if (isCodevalancheDialogDismissEvent({ key: event.key, defaultPrevented: event.defaultPrevented })) {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== "Tab" || event.defaultPrevented) return
    const node = dialogRef.current
    if (!node || typeof document === "undefined") return
    const elements = readDialogTabStops(node)
    const active = document.activeElement
    const landed = moveCodevalancheDialogTabFocus({
      key: event.key,
      shiftKey: event.shiftKey,
      focusables: elements.map((element) => ({
        isFocused: element === active,
        focus: () => element.focus(),
      })),
    })
    if (landed === null) {
      if (elements.length > 0) return
      if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1")
      node.focus()
    }
    event.preventDefault()
  }, [onClose])

  return { dialogRef, onKeyDown }
}
