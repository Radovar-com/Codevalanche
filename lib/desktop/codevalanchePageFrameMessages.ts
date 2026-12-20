/**
 * The only messages Studio accepts from a displayed page's private port (mandate 9, rule 4). The page's own
 * scripts share the frame with the shell, so any of these may be forged: none of them acts for the person.
 * A link needs a click in Studio, and a pick in comment mode only opens the comment box; writing, sending
 * and closing a thread always need the person's own click in the app (rule 5).
 */
import { PAGE_ANCHOR_LIMITS, type PageSnapshotElement } from "./codevalanchePageAnchors.ts"

export type PageScroll = { anchor: string | null; offset: number; y: number }
export type PageFrameRect = { x: number; y: number; width: number; height: number }
export type BoardBounds = { rect: PageFrameRect; narrow: boolean }
export type PagePick = {
  inline?: boolean
  kind: "element" | "selection"
  paint?: string[]
  tag: string
  anchorId: string | null
  selector: string
  quote: string | null
  prefix: string | null
  suffix: string | null
  elementText: string | null
  html: string
  rect: PageFrameRect
  /** The element's own box. `rect` is the click point for a click, so the size lives here. */
  box?: PageFrameRect
}
export type PageFrameMessage =
  | { board: BoardBounds }
  | { link: string }
  | { scroll: PageScroll }
  | { pick: PagePick }
  | { snapshot: PageSnapshotElement[] }
  | { marks: { id: string; rect: PageFrameRect }[] }
  | { commentExit: true }
  /** The page as it is drawn now, for an export: canvases as pictures, no scripts. Written by the page: only data. */
  | { exported: string }

const MAX_SNAPSHOT_ELEMENTS = 4000
const MAX_SNAPSHOT_TEXT = 20_000
const MAX_MARKS = 500

const finitePosition = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 32_000_000
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const optionalText = (value: unknown, limit: number): string | null | undefined =>
  value === null ? null : typeof value === "string" && value.length <= limit ? value || null : undefined

function readRect(value: unknown): PageFrameRect | null {
  const v = record(value)
  if (!v || Object.keys(v).length !== 4) return null
  const { x, y, width, height } = v
  return finitePosition(x) && finitePosition(y) && finitePosition(width) && finitePosition(height) && width >= 0 && height >= 0
    ? { x, y, width, height } : null
}

function readPick(v: Record<string, unknown>): PagePick | null {
  const paint = v.paint
  if (paint !== undefined && (!Array.isArray(paint) || paint.length !== 5 || !paint.every(n => typeof n === "string" && n.length <= 96))) return null
  const box = v.box === undefined ? undefined : readRect(v.box)
  if (box === null) return null
  if (Object.keys(v).length !== (paint ? 12 : 11) + (box ? 1 : 0) || (v.kind !== "element" && v.kind !== "selection")) return null
  if (typeof v.tag !== "string" || !/^[a-z][a-z0-9-]{0,23}$/u.test(v.tag)) return null
  if (typeof v.selector !== "string" || !v.selector || v.selector.length > PAGE_ANCHOR_LIMITS.selector) return null
  if (typeof v.html !== "string" || v.html.length > PAGE_ANCHOR_LIMITS.htmlExcerpt) return null
  const anchorId = optionalText(v.anchorId, PAGE_ANCHOR_LIMITS.anchorId)
  const quote = optionalText(v.quote, PAGE_ANCHOR_LIMITS.quote)
  const prefix = optionalText(v.prefix, PAGE_ANCHOR_LIMITS.context)
  const suffix = optionalText(v.suffix, PAGE_ANCHOR_LIMITS.context)
  const elementText = optionalText(v.elementText, PAGE_ANCHOR_LIMITS.elementText)
  const rect = readRect(v.rect)
  if (anchorId === undefined || quote === undefined || prefix === undefined || suffix === undefined || elementText === undefined || !rect) return null
  if (v.kind === "selection" ? !quote : quote !== null) return null
  return { ...(paint ? { paint } : {}), kind: v.kind, tag: v.tag, anchorId, selector: v.selector, quote, prefix, suffix, elementText, html: v.html, rect, ...(box ? { box } : {}) }
}

function readSnapshot(value: unknown): PageSnapshotElement[] | null {
  if (!Array.isArray(value) || value.length > MAX_SNAPSHOT_ELEMENTS) return null
  const elements: PageSnapshotElement[] = []
  for (const item of value) {
    const v = record(item)
    if (!v || Object.keys(v).length !== 4 || typeof v.ownAnchor !== "boolean" || typeof v.text !== "string" || v.text.length > MAX_SNAPSHOT_TEXT) return null
    if (typeof v.selector !== "string" || !v.selector || v.selector.length > PAGE_ANCHOR_LIMITS.selector) return null
    const anchorId = optionalText(v.anchorId, PAGE_ANCHOR_LIMITS.anchorId)
    if (anchorId === undefined) return null
    elements.push({ anchorId, ownAnchor: v.ownAnchor, selector: v.selector, text: v.text })
  }
  return elements
}

export function readCodevalanchePageFrameMessage(data: unknown): PageFrameMessage | null {
  const value = record(data)
  if (!value) return null
  const count = Object.keys(value).length
  if (count === 2 && value.type === "cv-page-link" && typeof value.href === "string" && value.href.length > 0 && value.href.length <= 2048) {
    return { link: value.href }
  }
  if (count === 4 && value.type === "cv-page-position" && (value.anchor === null || typeof value.anchor === "string" && value.anchor.length <= 120)
    && finitePosition(value.offset) && finitePosition(value.y) && value.y >= 0) {
    return { scroll: { anchor: value.anchor as string | null, offset: value.offset, y: value.y } }
  }
  if (count === 3 && value.type === "cv-page-board" && typeof value.narrow === "boolean") {
    const rect = readRect(value.rect)
    if (!rect || rect.width > 16384 || rect.height > 32000) return null
    return { board: { rect, narrow: value.narrow } }
  }
  if (value.type === "cv-page-inline" || value.type === "cv-page-pick") {
    const pick = readPick(value)
    if (pick && value.type === "cv-page-inline") pick.inline = true
    return pick ? { pick } : null
  }
  if (count === 2 && value.type === "cv-page-export" && typeof value.html === "string" && value.html.length <= 8_388_608
    && (value.html.length <= 2_796_202 || new TextEncoder().encode(value.html).byteLength <= 8_388_608)) {
    return { exported: value.html }
  }
  if (count === 2 && value.type === "cv-page-snapshot") {
    const snapshot = readSnapshot(value.elements)
    return snapshot ? { snapshot } : null
  }
  if (count === 2 && value.type === "cv-page-marks" && Array.isArray(value.items) && value.items.length <= MAX_MARKS) {
    const marks: { id: string; rect: PageFrameRect }[] = []
    for (const item of value.items) {
      const v = record(item)
      const rect = v && Object.keys(v).length === 2 && typeof v.id === "string" && v.id.length > 0 && v.id.length <= 80 ? readRect(v.rect) : null
      if (!rect) return null
      marks.push({ id: v!.id as string, rect })
    }
    return { marks }
  }
  if (count === 1 && value.type === "cv-page-comment-exit") return { commentExit: true }
  return null
}
