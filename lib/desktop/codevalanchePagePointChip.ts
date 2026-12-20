/**
 * "Point and ask" on a published page (Pages wave 1, Maintainer 14 Dec 2026): a click on an element in the page
 * becomes a chip beside the main chat composer, the same chip the Browser panel's annotate mode makes. The
 * person writes the request in the composer and Send carries the element's place with their words.
 *
 * The pick comes from a page an agent wrote, so it is only data: it names the element, it never sends.
 */
import { pageAddress } from "../codevalanche/workspace/codevalanchePageLink.ts"
import {
  buildCodevalanchePreviewAnnotationChip,
  type CodevalanchePreviewAnnotationChip,
} from "../codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import type { PagePick } from "./codevalanchePageFrameMessages.ts"

/** The key the chips of one page share, so a second click on the same element adds nothing. */
export const pagePointKey = (pageId: string) => "codevalanche-page:" + pageId

export function buildCodevalanchePagePointChip(input: {
  id: string
  pick: PagePick
  pageId: string
  version: number
  /** The size of the page's frame on screen, in the pixels of `pick.rect`. */
  viewport: { width: number; height: number }
  createdAt: string
}): CodevalanchePreviewAnnotationChip {
  const { pick } = input
  // A click sends the click point as `rect`; the element's own size is in `box`.
  const box = pick.box ?? pick.rect
  const text = (pick.quote ?? pick.elementText ?? "").replace(/\s+/gu, " ").trim().slice(0, 300) || null
  return buildCodevalanchePreviewAnnotationChip({
    id: input.id,
    evidence: {
      ariaLabel: null, className: null, id: pick.anchorId, pageRoute: "/", role: null,
      selector: pick.selector, tagName: pick.tag, text,
      rect: { left: box.x, top: box.y, width: box.width, height: box.height },
      viewport: { width: Math.round(input.viewport.width), height: Math.round(input.viewport.height), scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    },
    previewKey: pagePointKey(input.pageId),
    pageUrl: pageAddress(input.pageId, input.version),
    createdAt: input.createdAt,
  })
}
