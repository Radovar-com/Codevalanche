import { relocatePageAnchor, type PageSnapshotElement } from "@/lib/desktop/codevalanchePageAnchors.ts"
import { PAGE_COMMENT_CHIPS_PER_TURN, type PageCommentTarget } from "@/lib/desktop/codevalanchePageCommentTurn.ts"
import type { PagePick } from "@/lib/desktop/codevalanchePageFrameMessages.ts"

/** All targets in a comment belong to the same version, even if a newer one arrives. */
export type StartedComment = { picks: PagePick[]; version: number; text: string }
export const regionPick = (pick?: PagePick) => pick?.html.startsWith("<!--cv-region ")

export function togglePageTarget(old: StartedComment | null, pick: PagePick, version: number): StartedComment | null {
  if (!old?.picks.length) return { picks: [pick], text: old?.text ?? "", version }
  if (old.version !== version || regionPick(old.picks[0]) || regionPick(pick)) return old
  const rest = old.picks.filter(item => item.selector !== pick.selector)
  if (rest.length < old.picks.length) return rest.length || old.text ? { ...old, picks: rest } : null
  return rest.length < PAGE_COMMENT_CHIPS_PER_TURN ? { ...old, picks: [...rest, pick] } : old
}

export function commentTargets(picks: PagePick[], version: number): PageCommentTarget[] {
  return picks.map(pick => ({ tag: pick.tag, anchor: { version, anchorId: pick.anchorId, selector: pick.selector,
    quote: pick.quote, prefix: pick.prefix, suffix: pick.suffix, elementText: pick.elementText, htmlExcerpt: pick.html } }))
}

/** Reuse the frame's live positions, including scrolling. Thread ids cannot contain a colon. */
export function locateTargets(targets: readonly PageCommentTarget[], elements: readonly PageSnapshotElement[] | null, version: number) {
  if (!elements) return []
  return targets.flatMap(({ anchor }, index) => {
    const exact = anchor.version === version ? elements.findIndex(entry => entry.selector === anchor.selector) : -1
    const id = "selection:" + index, number = index + 1
    if (exact >= 0) return [{ id, number, element: exact }]
    const place = relocatePageAnchor(anchor, { elements, version })
    return place.found ? [{ id, number, element: place.element }] : []
  })
}
