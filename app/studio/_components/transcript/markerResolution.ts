// Resolving a transcript marker when the same transcript is on screen twice.
//
// ./messageAnchors.ts derives one anchor id per MESSAGE. That is correct for a
// single transcript and wrong the moment a split view renders the same thread in
// two panes: both panes emit the same DOM id, so a deep link lands in whichever
// one happens to come first in document order -- which is not the pane the user
// was reading. Ids must therefore be scoped to the SURFACE INSTANCE, and a
// marker must be resolved against a specific instance rather than globally.
//
// When a marker genuinely matches more than one surface, that is reported as a
// typed ambiguity. Picking one arbitrarily would be indistinguishable from
// correct behaviour in tests and wrong roughly half the time in front of a user.

import {
  TRANSCRIPT_MESSAGE_ANCHOR_PREFIX,
  buildTranscriptMessageAnchorId,
} from "./messageAnchors.ts"

const TRANSCRIPT_SURFACE_ANCHOR_SEPARATOR = "--"

/**
 * The surface id a transcript uses when its host has not named one.
 *
 * It exists so the scoped form is the ONLY form the DOM ever carries. A default
 * of "" would make an unnamed host fall back to the unscoped id, and the split
 * view would go back to emitting one id twice -- the exact defect this module
 * describes -- while every test kept passing.
 */
export const DEFAULT_TRANSCRIPT_SURFACE_ID = "transcript-main"

/** One rendered instance of a transcript. Two panes showing one thread are two of these. */
export interface TranscriptSurfaceInstance {
  readonly surfaceId: string
  readonly threadId: string
}

export interface TranscriptMarker {
  readonly threadId: string
  readonly messageId: string
  /**
   * The surface the marker was raised from, when known -- the pane the user
   * clicked in. This is what makes a split view unambiguous, so callers that
   * have it should always pass it.
   */
  readonly preferredSurfaceId?: string | null
}

interface TranscriptMarkerTarget {
  readonly surfaceId: string
  readonly anchorId: string
}

type TranscriptMarkerUnresolvedReason =
  | "invalid_marker"
  | "no_surface_for_thread"

type TranscriptMarkerResolution =
  | { readonly status: "resolved"; readonly target: TranscriptMarkerTarget }
  | { readonly status: "ambiguous"; readonly candidates: readonly TranscriptMarkerTarget[] }
  | { readonly status: "unresolved"; readonly reason: TranscriptMarkerUnresolvedReason }

/**
 * Anchor id scoped to one surface instance.
 *
 * The surface segment is sanitized the same way message ids are, and the two
 * segments are joined by a separator that cannot occur inside the message anchor
 * (which collapses any run of non-id characters to a single "-"), so a scoped id
 * can never be produced by two different (surface, message) pairs.
 */
export function buildScopedTranscriptAnchorId(
  surfaceId: string,
  messageId: string,
): string {
  const surface = surfaceId.trim().replace(/[^A-Za-z0-9_-]+/g, "-")
  const anchor = buildTranscriptMessageAnchorId(messageId)
  if (surface.length === 0 || anchor.length === 0) return ""
  return `${surface}${TRANSCRIPT_SURFACE_ANCHOR_SEPARATOR}${anchor}`
}

/**
 * Resolve a marker against the surfaces currently on screen.
 *
 * Order:
 *  1. a marker missing a thread or message id is invalid -- resolving it would
 *     mean guessing which conversation the user meant;
 *  2. a preferred surface that hosts the thread wins outright;
 *  3. exactly one surface hosts the thread -> resolved;
 *  4. more than one -> ambiguous, with every candidate returned so the caller can
 *     ask, highlight both, or fall back to its own pane -- but never so this
 *     function can choose for it;
 *  5. none -> unresolved.
 *
 * A preferred surface that does NOT host the thread is ignored rather than
 * honoured: scrolling a pane to a message it is not showing is a silent failure.
 */
function resolveTranscriptMarker(
  marker: TranscriptMarker,
  surfaces: readonly TranscriptSurfaceInstance[],
): TranscriptMarkerResolution {
  const threadId = marker.threadId.trim()
  const messageId = marker.messageId.trim()
  if (threadId.length === 0 || messageId.length === 0) {
    return { status: "unresolved", reason: "invalid_marker" }
  }

  const candidates: TranscriptMarkerTarget[] = []
  const seenSurfaceIds = new Set<string>()
  for (const surface of surfaces) {
    const surfaceId = surface.surfaceId.trim()
    if (surfaceId.length === 0) continue
    if (surface.threadId.trim() !== threadId) continue
    // A surface id is unique by contract; a repeat is a duplicated registration
    // of one pane, not a second pane.
    if (seenSurfaceIds.has(surfaceId)) continue
    seenSurfaceIds.add(surfaceId)

    const anchorId = buildScopedTranscriptAnchorId(surfaceId, messageId)
    if (anchorId.length === 0) continue
    candidates.push({ surfaceId, anchorId })
  }

  if (candidates.length === 0) {
    return { status: "unresolved", reason: "no_surface_for_thread" }
  }

  const preferred = (marker.preferredSurfaceId ?? "").trim()
  if (preferred.length > 0) {
    const match = candidates.find((candidate) => candidate.surfaceId === preferred)
    if (match) return { status: "resolved", target: match }
  }

  if (candidates.length === 1) {
    return { status: "resolved", target: candidates[0]! }
  }
  return { status: "ambiguous", candidates }
}

// --- The one door from an address to a DOM node ------------------------------
//
// Before this existed the transcript had TWO addressing schemes: the scoped
// anchor above (produced by the surface, consumed by nobody) and a
// `[data-message-id="..."]` scan (consumed by the prompt rail and the scroll
// controller, scoped to nothing -- in a split view it returns whichever pane is
// first in document order). Everything that turns an address into an element now
// goes through `queryTranscriptAnchorElement`, so there is one scheme to keep
// correct. `data-message-id` stays on the article as DATA -- e2e specs and the
// container's source pin read it -- but it is no longer an address.

const TRANSCRIPT_ANCHOR_ID_PATTERN = /^[A-Za-z0-9_-]+$/

/**
 * An anchor id is built from two sanitized segments, so it can only ever be
 * `[A-Za-z0-9_-]+`. Re-checking that here is not defensive noise: it is what
 * lets the lookup use an attribute selector with an interpolated value and still
 * be unable to carry a selector fragment. A value that fails the check is a bug
 * upstream, and returning null is the fail-closed answer -- a partial selector
 * would match some other element.
 */
function queryTranscriptAnchorElement(
  root: ParentNode | null | undefined,
  anchorId: string,
): HTMLElement | null {
  if (!root) return null
  if (!TRANSCRIPT_ANCHOR_ID_PATTERN.test(anchorId)) return null
  // `[id="..."]` rather than `#...`: an id is allowed to start with a digit,
  // which `#` would reject as an invalid selector.
  return root.querySelector<HTMLElement>(`[id="${anchorId}"]`)
}

const TRANSCRIPT_SURFACE_ANCHOR_INFIX =
  `${TRANSCRIPT_SURFACE_ANCHOR_SEPARATOR}${TRANSCRIPT_MESSAGE_ANCHOR_PREFIX}`

/**
 * The surface id a container is actually rendering, read off the first anchored
 * message inside it.
 *
 * A navigator bound to one scroll container (the prompt rail, the scroll
 * controller) is by construction navigating whatever surface that container
 * renders. Reading it here rather than requiring every host to hand the same id
 * to three components removes the failure where one of the three is forgotten
 * and every lookup silently returns nothing.
 *
 * Returns null when the container renders no anchored message, which is the
 * honest answer: there is nothing to navigate yet.
 */
export function readRenderedTranscriptSurfaceId(
  root: ParentNode | null | undefined,
): string | null {
  if (!root) return null
  const anchored = root.querySelector<HTMLElement>(`[id*="${TRANSCRIPT_SURFACE_ANCHOR_INFIX}"]`)
  const anchorId = anchored?.id ?? ""
  const separatorIndex = anchorId.indexOf(TRANSCRIPT_SURFACE_ANCHOR_INFIX)
  if (separatorIndex <= 0) return null
  const surfaceId = anchorId.slice(0, separatorIndex)
  return TRANSCRIPT_ANCHOR_ID_PATTERN.test(surfaceId) ? surfaceId : null
}

/**
 * The element for `messageId` as rendered by ONE surface.
 *
 * For a caller that already knows which pane it is (it is that pane). A caller
 * holding a marker from somewhere else must use `findTranscriptMarkerElement`,
 * which decides the pane first.
 */
export function findTranscriptMessageElement(
  root: ParentNode | null | undefined,
  surfaceId: string,
  messageId: string,
): HTMLElement | null {
  return queryTranscriptAnchorElement(root, buildScopedTranscriptAnchorId(surfaceId, messageId))
}

/**
 * Resolve a marker to the element it points at, or to nothing.
 *
 * Ambiguous and unresolved both yield null on purpose: scrolling "a" pane when
 * the marker did not say which one is wrong about half the time, and wrong
 * silently. The caller sees null and can ask, or stay put.
 */
export function findTranscriptMarkerElement(
  root: ParentNode | null | undefined,
  marker: TranscriptMarker,
  surfaces: readonly TranscriptSurfaceInstance[],
): HTMLElement | null {
  const resolution = resolveTranscriptMarker(marker, surfaces)
  if (resolution.status !== "resolved") return null
  return queryTranscriptAnchorElement(root, resolution.target.anchorId)
}
