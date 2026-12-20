import { useSyncExternalStore } from "react"

/**
 * Whether the Welcome (sign in, or continue as Guest) is on screen right now.
 *
 * THE FAILURE THIS EXISTS TO PREVENT. On a brand-new install the Welcome and
 * the guided setup both decide to open on the same boot. The setup is a modal
 * dialog: it hides everything else from screen readers, pulls keyboard focus
 * into itself and turns pointer events off on the page. The Welcome is drawn
 * above it, so the person sees the Welcome, but their first click on it lands
 * on the setup's backdrop, closes the setup as "resume later", and does
 * nothing they can see. They then arrive in an empty Studio with no guide.
 *
 * The Welcome reports itself here; the setup gate waits while it is up and
 * opens once the person has chosen Guest or signed in.
 */
let shown = false
const listeners = new Set<() => void>()

export function setCodevalancheWelcomeScreenShown(next: boolean): void {
  if (shown === next) return
  shown = next
  for (const listener of listeners) listener()
}

function isCodevalancheWelcomeScreenShown(): boolean {
  return shown
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useCodevalancheWelcomeScreenShown(): boolean {
  return useSyncExternalStore(subscribe, isCodevalancheWelcomeScreenShown, () => false)
}

/**
 * Whether the Welcome has DECIDED for this document: it either shows, or it
 * knows it will not (an account session, a chosen Guest). Until then a Studio
 * drawn below it is not proof that the person can use Studio: the Welcome may
 * still open over it (Astra's review, 3 Dec 2026, update health).
 */
let settled = false

export function setCodevalancheWelcomeScreenSettled(next: boolean): void {
  if (settled === next) return
  settled = next
  for (const listener of listeners) listener()
}

function isCodevalancheWelcomeScreenSettledAway(): boolean {
  return settled && !shown
}

/** The Welcome has decided and is not on screen. */
export function useCodevalancheWelcomeScreenSettledAway(): boolean {
  return useSyncExternalStore(subscribe, isCodevalancheWelcomeScreenSettledAway, () => false)
}
