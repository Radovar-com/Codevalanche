"use client"

/**
 * Hands-free voice mode, in the chat (owner-approved interface, 23 Oct 2026).
 * The text is above, where the agent writes:
 *
 *  - THE LIVE BUBBLE. While the person speaks, their words form at the bottom
 *    of the chat as their own message, in the same bubble as a sent one, with
 *    a caret and the last, still uncertain words in grey. Before any word is
 *    known (and on a computer that decodes too slowly to show words while
 *    they are said) it is three pulsing dots.
 *  - THE HANDOFF. When the turn ends the bubble holds the final words until
 *    the composer has taken them, and is gone in the same render the sent
 *    message appears in, at the same place: one message, never two.
 *  - THE LIT WORDS. While the reply's spoken summary (its first paragraph) is
 *    being said, the words not said yet are drawn muted, and they light as the
 *    audio reaches them. Interrupted, the light stops where the voice stopped
 *    until the person's next message is sent.
 */

import { useLayoutEffect, useMemo, type ReactNode, type RefObject } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioUserMessageText } from "./CodevalancheStudioChatMessageView"
import { readCodevalancheVoiceBlock } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { readCodevalancheStudioVoiceReplyAddress, type CodevalancheStudioVoiceReplyRef } from "./useCodevalancheStudioVoiceReply"
import {
  countCodevalancheVoiceKaraokeWords,
  planCodevalancheVoiceKaraokeBoundary,
  planCodevalancheVoiceLiveBubbles,
  splitCodevalancheVoiceFormingWords,
  readCodevalancheVoiceKaraokeOpening,
  useCodevalancheVoiceKaraoke,
  useCodevalancheVoiceModeLive,
  type CodevalancheVoiceKaraoke,
  type CodevalancheVoiceShownMessage,
} from "./codevalancheVoiceModeLive.ts"

function UserVoiceBubble(props: { readonly testId: string; readonly label?: string; readonly children: ReactNode }) {
  return (
    <div data-testid={props.testId} className="flex justify-end gap-3" aria-label={props.label}>
      <div className="max-w-[86%]">
        <CodevalancheStudioUserMessageText body={props.children} />
      </div>
    </div>
  )
}

export function CodevalancheVoiceModeLiveBubbles(props: {
  readonly ownerId: string | null
  readonly shownUserTexts: readonly (string | CodevalancheVoiceShownMessage | null | undefined)[]
}) {
  const live = useCodevalancheVoiceModeLive(props.ownerId)
  const seen = useMemo(() => new Set<string>(), [props.ownerId])
  if (!live) return null
  const { finals, finalKeys, forming } = planCodevalancheVoiceLiveBubbles(props.ownerId, live, props.shownUserTexts, Date.now(), seen)
  if (finals.length === 0 && !forming) return null
  return (
    <>
      {finals.map((text, index) => (
        <UserVoiceBubble key={finalKeys?.[index] ?? `${index}:${text}`} testId="studio-voice-live-message-final">{text}</UserVoiceBubble>
      ))}
      {forming ? (
        <UserVoiceBubble testId="studio-voice-live-message" label={studioT("studio.remaining.voiceMode.ui.liveMessage")}>
          {forming.text ? (() => {
            const { sure, tail } = splitCodevalancheVoiceFormingWords(forming.text, forming.settled)
            return (
              <>
                <span>{sure}</span>
                {tail ? <span data-testid="studio-voice-live-message-tail" className="text-[var(--cv-fg-muted)]">{tail}</span> : null}
                {forming.settled ? null : <span aria-hidden className="cv-voice-caret" />}
              </>
            )
          })() : (
            <span data-testid="studio-voice-live-message-dots" className="cv-voice-dots" aria-hidden>
              <i /><i /><i />
            </span>
          )}
        </UserVoiceBubble>
      ) : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// The lit words, drawn with the CSS Custom Highlight API: a range over the
// paragraph's text, so the markdown the reply renders is never re-rendered or
// rewrapped while it is read. Without the API the reply simply stays as it is.
// ---------------------------------------------------------------------------

const HIGHLIGHT_NAME = "cv-voice-upcoming"

type VoiceHighlight = { add(range: Range): void; delete(range: Range): void; readonly size: number }
type HighlightRegistry = { get(name: string): VoiceHighlight | undefined; set(name: string, value: VoiceHighlight): void; delete(name: string): void }
type HighlightConstructor = new () => VoiceHighlight
type ReadReply = CodevalancheStudioVoiceReplyRef["readReply"]

function readHighlightApi(): { registry: HighlightRegistry; Highlight: HighlightConstructor } | null {
  if (typeof window === "undefined") return null
  const registry = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights
  const Highlight = (globalThis as { Highlight?: HighlightConstructor }).Highlight
  return registry && typeof Highlight === "function" ? { registry, Highlight } : null
}

function comparable(text: string): string {
  return text.normalize("NFC").toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()
}

/** Match spoken text only inside the speaking answer in this transcript. Steered answers can span several articles. */
export function findCodevalancheVoiceKaraokeParagraph(root: ParentNode, karaoke: CodevalancheVoiceKaraoke, readReply?: ReadReply): Element | null {
  const { answerId, part } = readCodevalancheStudioVoiceReplyAddress(karaoke.replyId)
  const opening = comparable(readCodevalancheVoiceKaraokeOpening(karaoke))
  if (!opening) return null
  const selector = `[data-voice-reply-id="${CSS.escape(answerId)}"] [data-testid="playlist-assistant-response"] :is(p, li:not(:has(p)))`
  const paragraphs = Array.from(root.querySelectorAll(selector), element => ({element, text: comparable(element.textContent ?? "")}))
  const matching = paragraphs.filter(block => block.text.startsWith(opening))
  if (!matching.length) return null
  const sentence = comparable(karaoke.chunks.find(Boolean)?.text ?? "")
  const exact = matching.length > 1 ? matching.filter(block => block.text.startsWith(sentence)) : matching
  const candidates = exact.length ? exact : matching
  if (part === 1) return candidates[0]!.element
  if (!readReply?.(karaoke.replyId)) return null

  // Identical openings can occur in successive spoken parts of the same answer.
  // Walk the previous parts in transcript order before selecting this occurrence.
  let from = 0
  for (let previous = 1; previous < part; previous++) {
    const reply = readReply(previous === 1 ? answerId : `${answerId}#voice-${previous}`)
    if (!reply) return null
    const block = readCodevalancheVoiceBlock(reply.text, reply.complete)
    if (block.kind === "pending") return null
    const spoken = comparable(block.kind === "absent" ? reply.text : block.spoken)
    const index = paragraphs.findIndex((paragraph, i) => i >= from && paragraph.text.length > 0
      && (paragraph.text.startsWith(spoken) || spoken.startsWith(paragraph.text)))
    if (index >= 0) from = index + 1
  }
  return paragraphs.slice(from).find(paragraph => candidates.includes(paragraph))?.element ?? null
}

/** A range from character `offset` of `element`'s text to its end. */
function rangeFrom(element: Element, offset: number): Range | null {
  const walker = element.ownerDocument.createTreeWalker(element, 4 /* NodeFilter.SHOW_TEXT */)
  let seen = 0
  let node = walker.nextNode() as Text | null
  while (node) {
    const length = node.data.length
    if (seen + length > offset) {
      const range = element.ownerDocument.createRange()
      range.setStart(node, Math.max(0, offset - seen))
      range.setEnd(element, element.childNodes.length)
      return range
    }
    seen += length
    node = walker.nextNode() as Text | null
  }
  return null
}

function isPlaying(karaoke: CodevalancheVoiceKaraoke): boolean {
  return !karaoke.stopped && karaoke.chunks.some(chunk => chunk?.said === "playing")
}

export function CodevalancheVoiceModeKaraoke(props: {
  readonly ownerId: string | null
  readonly transcriptRef?: RefObject<HTMLElement | null>
  readonly readReply?: ReadReply
}) {
  const karaoke = useCodevalancheVoiceKaraoke(props.ownerId)
  useLayoutEffect(() => {
    const api = readHighlightApi()
    const root = props.transcriptRef?.current
    if (!karaoke || !api || !root) return
    let paragraph: Element | null = null
    let text = ""
    let lastWords = -1
    let range: Range | null = null
    const replaceRange = (next: Range | null) => {
      const group = api.registry.get(HIGHLIGHT_NAME)
      if (range) group?.delete(range)
      if (next) {
        const highlight = group ?? new api.Highlight()
        highlight.add(next)
        if (!group) api.registry.set(HIGHLIGHT_NAME, highlight)
      } else if (group?.size === 0) api.registry.delete(HIGHLIGHT_NAME)
      range = next
    }
    const draw = () => {
      if (!paragraph) return
      const words = countCodevalancheVoiceKaraokeWords(karaoke, performance.now())
      if (words === lastWords) return
      lastWords = words
      const offset = planCodevalancheVoiceKaraokeBoundary(text, words)
      replaceRange(offset < text.length ? rangeFrom(paragraph, offset) : null)
    }
    const locate = (records: MutationRecord[] = []) => {
      const next = findCodevalancheVoiceKaraokeParagraph(root, karaoke, props.readReply)
      if (next === paragraph && !records.some(record => next?.contains(record.target))) return
      paragraph = next
      text = next?.textContent ?? ""
      lastWords = -1
      if (paragraph) draw()
      else replaceRange(null)
    }
    locate()
    const observer = typeof MutationObserver === "function" ? new MutationObserver(locate) : null
    observer?.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-voice-reply-id"] })
    let frame = 0
    if (isPlaying(karaoke) && typeof window.requestAnimationFrame === "function") {
      const tick = () => { draw(); frame = window.requestAnimationFrame(tick) }
      frame = window.requestAnimationFrame(tick)
    }
    return () => {
      observer?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
      replaceRange(null)
    }
  }, [karaoke, props.transcriptRef, props.readReply])
  return null
}
