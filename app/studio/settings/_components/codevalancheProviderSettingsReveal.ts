"use client"

/**
 * codevalancheProviderSettingsReveal.ts
 *
 * The Providers half of "a ring's Details lands on that account" (owner, 14 Oct
 * 2026). A ring leaves a request in `codevalancheProviderSettingsFocus.ts`;
 * the Providers section takes it here and:
 *
 *   1. opens the provider's card (`details[data-provider-family]`) as soon as
 *      the card exists, leaving every other card as it was;
 *   2. waits for that account's row (`li[data-provider-peer]`), which may be
 *      drawn only after the settings model or the accounts list arrives;
 *   3. scrolls the row to the middle, focuses it, and lights it briefly.
 *
 * The wait is an observer of the section's own subtree, never a poll, and it is
 * bounded: when the row has not appeared within the timeout the card is still
 * open, scrolled to and its header focused. It ends early when the section
 * unmounts or goes out of view, when a newer request arrives, and when the
 * person starts doing something else (a press, a key, a scroll) - a late row
 * must not take focus away from someone who has already moved on.
 */

/** How long Providers waits for the account's row before it settles for the card. */
export const CODEVALANCHE_PROVIDER_SETTINGS_REVEAL_TIMEOUT_MS = 4_000
/** The light on the row: held, then faded. */
const HIGHLIGHT_MS = 1_800
/** With reduced motion the light is held and then simply removed: nothing fades. */
const HIGHLIGHT_REDUCED_MOTION_MS = 1_400
/** A wash of the focus accent over the row. */
const HIGHLIGHT_FILL = "color-mix(in srgb, var(--codevalanche-teal) 10%, transparent)"
/** A soft ring in the same accent, only where no focus outline already marks the row. */
const HIGHLIGHT_RING = "0 0 0 2px color-mix(in srgb, var(--codevalanche-teal) 45%, transparent)"
const HIGHLIGHT_RING_OFF = "0 0 0 2px transparent"
/** The light's animation id, so it can be told apart from the element's own transitions. */
const CODEVALANCHE_PROVIDER_SETTINGS_HIGHLIGHT_ID = "codevalanche-provider-settings-highlight"
/** What the person does that ends the wait: they have moved on. */
const TAKEOVER_EVENTS = ["pointerdown", "keydown", "wheel"] as const

function showsFocusOutline(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible")
  } catch {
    return false
  }
}

/**
 * A wash of the focus accent that fades out (held, then simply removed, under
 * reduced motion). When keyboard-style focus already draws the outline, the
 * wash is all it adds; otherwise a soft ring marks the row too. Cancellable.
 */
function lightUp(element: HTMLElement, focused: HTMLElement): Animation | null {
  if (typeof element.animate !== "function") return null
  const view = element.ownerDocument.defaultView
  const reducedMotion = view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  const ringed = !showsFocusOutline(focused)
  const lit = { backgroundColor: HIGHLIGHT_FILL, ...(ringed ? { boxShadow: HIGHLIGHT_RING } : {}) }
  if (reducedMotion) {
    return element.animate([lit, lit], { id: CODEVALANCHE_PROVIDER_SETTINGS_HIGHLIGHT_ID, duration: HIGHLIGHT_REDUCED_MOTION_MS })
  }
  // It fades to the element's own colour, so the end of the light is not a jump.
  const off = {
    backgroundColor: view?.getComputedStyle(element).backgroundColor || "transparent",
    ...(ringed ? { boxShadow: HIGHLIGHT_RING_OFF } : {}),
  }
  return element.animate(
    [{ ...lit, offset: 0 }, { ...lit, offset: 0.35, easing: "ease-out" }, { ...off, offset: 1 }],
    { id: CODEVALANCHE_PROVIDER_SETTINGS_HIGHLIGHT_ID, duration: HIGHLIGHT_MS },
  )
}

/**
 * Open the target's card, wait for its row, then scroll to it, focus it and
 * light it. Returns the cancel: it stops the wait (observer, deadline,
 * listeners) and puts out the light. Safe to call more than once.
 */
export type CodevalancheSettingsRevealPlace = { focus: HTMLElement; scroll: HTMLElement; block: ScrollLogicalPosition }

/** Shared bounded reveal lifecycle for both the legacy card and the flat connection center. */
export function revealCodevalancheSettingsFocusTarget(input: {
  readonly root: HTMLElement
  readonly findTarget: () => CodevalancheSettingsRevealPlace | null
  readonly findFallback: () => CodevalancheSettingsRevealPlace | null
  readonly timeoutMs?: number
}): () => void {
  const { root } = input
  const ownerDocument = root.ownerDocument
  let observer: MutationObserver | null = null
  let deadline: ReturnType<typeof setTimeout> | null = null
  let light: Animation | null = null
  let settled = false

  const stopWaiting = () => {
    observer?.disconnect()
    observer = null
    if (deadline !== null) clearTimeout(deadline)
    deadline = null
    for (const type of TAKEOVER_EVENTS) ownerDocument.removeEventListener(type, onTakeover, true)
  }
  function onTakeover() {
    settled = true
    stopWaiting()
  }
  const land = (place: { focus: HTMLElement; scroll: HTMLElement; block: ScrollLogicalPosition }) => {
    settled = true
    stopWaiting()
    place.scroll.scrollIntoView({ block: place.block })
    place.focus.focus({ preventScroll: true })
    light = lightUp(place.scroll, place.focus)
  }
  const tryRow = (): boolean => {
    const place = input.findTarget()
    if (!place) return false
    land(place)
    return true
  }

  if (!tryRow()) {
    observer = new MutationObserver(() => {
      if (!settled) tryRow()
    })
    observer.observe(root, { childList: true, subtree: true })
    for (const type of TAKEOVER_EVENTS) ownerDocument.addEventListener(type, onTakeover, true)
    deadline = setTimeout(() => {
      deadline = null
      if (settled || tryRow()) return
      const fallback = input.findFallback()
      if (!fallback) {
        settled = true
        stopWaiting()
        return
      }
      land(fallback)
    }, input.timeoutMs ?? CODEVALANCHE_PROVIDER_SETTINGS_REVEAL_TIMEOUT_MS)
  }

  return () => {
    settled = true
    stopWaiting()
    light?.cancel()
    light = null
  }
}
