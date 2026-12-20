/**
 * Find (Ctrl+F) opens Search in the conversation sidebar. A classic sidebar that is collapsed is not mounted, so the
 * request used to be lost (Neon P3, 24 Nov 2026). The request now waits for the sidebar: a mounted sidebar takes it
 * at once; otherwise the caller brings the sidebar back and it takes the request when it mounts.
 */
export const CODEVALANCHE_STUDIO_OPEN_SEARCH_EVENT = "codevalanche-studio-open-search"
let pending = false

/** Asks for Search. True when a mounted sidebar took it; false leaves it waiting for the next sidebar to mount. */
export function requestCodevalancheStudioSearch(): boolean {
  pending = true
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SEARCH_EVENT))
  return !pending
}
/** The sidebar takes the waiting request (on the event, or when it mounts). */
export function takeCodevalancheStudioSearchRequest(): boolean {
  const waiting = pending
  pending = false
  return waiting
}
/** Nothing will mount to take it: the request is dropped, so it cannot open Search by surprise later. */
export function dropCodevalancheStudioSearchRequest() { pending = false }
