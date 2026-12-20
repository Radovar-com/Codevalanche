import { findTranscriptMessageElement } from "./markerResolution.ts"
import { publishCodevalancheTranscriptRevealRequest } from "./revealRequest.ts"

/** Frames to wait for a row the window has to mount first; past that the click stays put rather than land elsewhere. */
const MOUNT_FRAMES = 60
/** Rows mounted above the destination settle their heights over a frame or two: land on it again. */
const SETTLE_FRAMES = 3

/** Set on the row "See what followed" landed on, for the Windows probe; only one row carries it. */
const CODEVALANCHE_STEER_CONTINUATION_LANDED_ATTRIBUTE = "data-continuation-landed"

/**
 * Execuție 36, COR-V (5 Dec 2026): "See what followed" from an intervention
 * shows exactly the first row of its continuation, also when that row is not
 * mounted: the click asks the transcript window to open far enough to hold it
 * (the reveal request the window already answers for restore and search),
 * waits for the row, then scrolls it to the top. Before, the click only
 * scrolled to a row that happened to be mounted and otherwise did nothing.
 */
export function revealCodevalancheStudioSteerContinuation(input: {
  readonly root: ParentNode
  readonly surfaceId: string
  /** The conversation the transcript window is keyed by (the panel's conversation id). */
  readonly conversationKey: string
  readonly targetId: string
  readonly requestFrame?: (callback: () => void) => unknown
}): void {
  const frame = input.requestFrame ?? ((callback: () => void) => requestAnimationFrame(() => callback()))
  const find = () => findTranscriptMessageElement(input.root, input.surfaceId, input.targetId)
  if (!find()) publishCodevalancheTranscriptRevealRequest({ conversationKey: input.conversationKey, messageId: input.targetId })
  let waited = 0
  let landed = 0
  const step = () => {
    const target = find()
    if (!target) {
      if (++waited < MOUNT_FRAMES) frame(step)
      return
    }
    if (landed === 0) {
      for (const previous of input.root.querySelectorAll(`[${CODEVALANCHE_STEER_CONTINUATION_LANDED_ATTRIBUTE}]`)) {
        previous.removeAttribute(CODEVALANCHE_STEER_CONTINUATION_LANDED_ATTRIBUTE)
      }
      target.setAttribute(CODEVALANCHE_STEER_CONTINUATION_LANDED_ATTRIBUTE, "true")
    }
    target.scrollIntoView({ block: "start" })
    if (++landed < SETTLE_FRAMES) frame(step)
  }
  step()
}
