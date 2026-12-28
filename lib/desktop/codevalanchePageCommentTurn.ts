/**
 * "Send to agent" for comments on a page (mandate 8.3): one person's turn per batch of at most eight threads,
 * in the same shape as a marked-element turn. The person's words come first, numbered when there are several;
 * then one block per thread with `- key: value` lines the agent can act on; then everything the page itself
 * wrote (quote, element text, HTML) inside one untrusted-data envelope, because an agent wrote the page and it
 * may contain text that reads like an instruction.
 *
 * No sentence of Codevalanche's is added: the keys are the same bytes in every interface language.
 */
import { wrapCodevalancheUntrustedData } from "../agent/codevalancheUntrustedDataEnvelope.ts"
import { pageAddress } from "../codevalanche/workspace/codevalanchePageLink.ts"
import { limitUnicodeScalars } from "../limitUnicodeScalars.ts"
import { PAGE_COMMENT_SCALARS } from "../generated/contracts/wire-constants/wire-constants.ts"
import type { z } from "zod"
import type { AnchoredElement } from "../generated/contracts/workspace-routes/page-owner-replies.ts"
import type { PageAnchor } from "./codevalanchePageAnchors.ts"

export const PAGE_COMMENT_CHIPS_PER_TURN = 8
export const PAGE_COMMENT_MAX_LENGTH = PAGE_COMMENT_SCALARS

export function latestPageCommentText(text: string) {
  return text.length <= PAGE_COMMENT_MAX_LENGTH ? text : Array.from(text).slice(-PAGE_COMMENT_MAX_LENGTH).join("")
}
/** The envelope's source label. The transcript reads a page-comment turn back only with this label. */
export const PAGE_COMMENT_UNTRUSTED_SOURCE = "the page the agent published"

export type PageCommentTarget = z.infer<typeof AnchoredElement>

export type PageCommentChip = {
  additionalAnchors?: readonly PageCommentTarget[]
  threadId: string
  pageId: string
  version: number
  /** The element's tag as the frame reported it (`p`, `td`, ...). */
  tag: string
  anchor: PageAnchor
  /** The person's own words in the thread, sent as theirs. */
  comment: string
}

export type PageCommentTurn = { prompt: string; threadIds: string[] }

const oneLine = (value: string) => Array.from(value, character => {
  const code = character.codePointAt(0) ?? 0
  return code <= 31 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? " " : character
}).join("").replace(/\s+/gu, " ").trim()

const safeTag = (tag: string) => /^[a-z][a-z0-9-]{0,23}$/u.test(tag.toLowerCase()) ? tag.toLowerCase() : "element"
/** An anchor id is written by the agent; only an identifier-shaped one is repeated outside the envelope. */
const safeAnchorId = (id: string | null) => id && /^[A-Za-z0-9_.:-]{1,120}$/u.test(id) ? id : null

/**
 * Antigravity (spec 8.4): "Send to agent" composes no turn. The quoted place and the person's words go into the
 * message box as plain text the person can read, change and send themselves; nothing the page wrote is hidden.
 */
export function buildCodevalanchePageCommentDraft(chips: readonly PageCommentChip[]): string {
  return chips.map(chip => {
    const quotes = [chip, ...chip.additionalAnchors ?? []].map(({ anchor, tag }) => {
      const area = /^<!--cv-region (\d{1,5}) (\d{1,5}) (\d{1,5}) (\d{1,5}) (\d{1,5}) (\d{1,5}) -?\d{1,5} -?\d{1,5}-->/u.exec(anchor.htmlExcerpt)
      const context = limitUnicodeScalars(oneLine(anchor.quote ?? anchor.elementText ?? (chip.additionalAnchors?.length ? tag : "")), 300)
      const where = area ? `${pageAddress(chip.pageId, chip.anchor.version)} · (${area[1]}, ${area[2]}) ${area[3]}×${area[4]} / ${area[5]}×${area[6]} · ${context}` : context
      return where ? `> ${where}` : ""
    }).filter(Boolean)
    const words = limitUnicodeScalars(chip.comment.trim(), PAGE_COMMENT_MAX_LENGTH)
    return [...quotes, words].join("\n")
  }).filter(Boolean).join("\n\n")
}

/** Splits the threads into turns of at most eight and writes each turn's prompt. */
export function buildCodevalanchePageCommentTurns(chips: readonly PageCommentChip[], envelopeId?: () => string): PageCommentTurn[] {
  const turns: PageCommentTurn[] = []
  // Keep the existing eight-element budget without splitting a shared comment.
  for (let at = 0; at < chips.length;) {
    let count = 0
    const batch: PageCommentChip[] = []
    while (at < chips.length) {
      const next = chips[at]!
      const size = 1 + (next.additionalAnchors?.length ?? 0)
      if (count && count + size > PAGE_COMMENT_CHIPS_PER_TURN) break
      batch.push(next)
      count += size
      at++
    }
    turns.push({ prompt: pageCommentPrompt(batch, envelopeId?.()), threadIds: batch.map(chip => chip.threadId) })
  }
  return turns
}

function pageCommentPrompt(chips: readonly PageCommentChip[], id: string | undefined) {
  const targets: PageCommentChip[] = []
  const message = chips.map(chip => {
    const numbers = [chip, ...chip.additionalAnchors ?? []].map(target => targets.push({ ...chip, ...target }))
    const text = limitUnicodeScalars(chip.comment.trim(), PAGE_COMMENT_MAX_LENGTH)
    return chips.length === 1 ? text : `${numbers.join(", ")}. ${text}`
  }).join("\n")
  const blocks = targets.map((chip, index) => {
    const lines = [`[${index + 1}] ${safeTag(chip.tag)}`, `- page: ${pageAddress(chip.pageId, chip.version)}`, `- version: ${chip.version}`, `- thread: ${oneLine(chip.threadId)}`]
    if (chip.anchor.version !== chip.version) lines.push(`- commented-version: ${chip.anchor.version}`)
    const anchorId = safeAnchorId(chip.anchor.anchorId)
    lines.push(anchorId ? `- anchor: ${anchorId}` : `- selector: ${oneLine(chip.anchor.selector)}`)
    return lines.join("\n")
  })
  const pageText = targets.map((chip, index) => [
    chip.anchor.quote ? `[${index + 1}] quote: ${oneLine(chip.anchor.quote)}` : null,
    chip.anchor.elementText ? `[${index + 1}] text: ${oneLine(chip.anchor.elementText)}` : null,
    chip.anchor.htmlExcerpt ? `[${index + 1}] html: ${oneLine(chip.anchor.htmlExcerpt)}` : null,
  ].filter(Boolean).join("\n")).filter(Boolean).join("\n")
  const envelope = pageText ? wrapCodevalancheUntrustedData({ source: PAGE_COMMENT_UNTRUSTED_SOURCE, content: pageText, ...(id ? { id } : {}) }) : null
  return [message, ...blocks, envelope].filter(Boolean).join("\n\n")
}
