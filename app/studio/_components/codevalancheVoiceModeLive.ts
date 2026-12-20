"use client"

/**
 * What voice mode shows OUTSIDE the composer (owner-approved interface,
 * 23 Oct 2026): the words being said, as the person's own message forming at
 * the bottom of the chat, and how far the reply's spoken summary has been
 * said, so its words light up as they are heard. A sent message carries no
 * mark of having been spoken (owner, 30 Oct 2026): it is the person's message.
 *
 * The voice component publishes and the transcript reads. They live in
 * different subtrees (the run bar under the composer, the chat above it), so
 * they meet in one small store per window instead of a prop threaded through
 * the panel. Everything here is in memory.
 */

import { useSyncExternalStore } from "react"
import { stripCodevalancheVoiceTurnInstruction } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS, type CodevalancheVoiceSubmission } from "./codevalancheVoiceModeContract.ts"

export { CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS }

export type CodevalancheVoiceShownMessage = {
  readonly text: string
  readonly createdAt: string | null
}
type ShownVoiceMessage = string | CodevalancheVoiceShownMessage | null | undefined

export type CodevalancheVoiceModeLiveSnapshot = {
  /**
   * The utterance being said or transcribed. `text` is null while no word is
   * known yet (the dots); `settled` is false while the person is still
   * talking, when the last words may still change.
   */
  readonly forming: { readonly text: string | null; readonly settled: boolean } | null
  /** Final texts waiting for the composer, oldest first. */
  readonly waiting: readonly string[]
  /** Just accepted by the composer; drawn until the transcript shows it. */
  readonly handed: { readonly text: string; readonly at: number } | null
  /** Capture-order receipts from the active session, including busy sends. */
  readonly submissions?: readonly CodevalancheVoiceSubmission[]
}

const listeners = new Set<() => void>()
const live = new Map<string, CodevalancheVoiceModeLiveSnapshot>()
const karaokeByOwner = new Map<string, CodevalancheVoiceKaraoke>()

function notify() {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The same words, whatever spacing or case they were typed or heard in. */
export function normalizeCodevalancheVoiceModeText(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLocaleLowerCase()
}

function sameSnapshot(a: CodevalancheVoiceModeLiveSnapshot | undefined, b: CodevalancheVoiceModeLiveSnapshot | null) {
  if (!a || !b) return !a && !b
  return a.forming?.text === b.forming?.text && a.forming?.settled === b.forming?.settled && (a.forming === null) === (b.forming === null)
    && a.waiting.length === b.waiting.length && a.waiting.every((text, index) => text === b.waiting[index])
    && a.handed?.text === b.handed?.text && a.handed?.at === b.handed?.at
    && a.submissions === b.submissions
}

/** Handed utterances the chat already drew as a real message (owner and hand-off time). */
const handedShown = new Set<string>()

/** How many of the newest words are still drawn as uncertain while the person talks. */
const UNCERTAIN_TAIL_WORDS = 2

type VoiceWord = { start: number; end: number; through: number }
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null
// Audio ticks reuse the offsets of the current chunks and paragraph.
const recentWords = new Map<string, VoiceWord[]>()
function voiceWords(text: string): VoiceWord[] {
  const cached = recentWords.get(text)
  if (cached) return cached
  const spans: VoiceWord[] = []
  if (segmenter) {
    let prefix = false
    for (const { segment, index, isWordLike } of segmenter.segment(text)) {
      if (/^\s+$/u.test(segment)) { prefix = false; continue }
      const last = spans.at(-1)
      if (last?.end === index && (!isWordLike || prefix)) {
        last.end += segment.length
      } else {
        spans.push({ start: index, end: index + segment.length, through: 0 })
        prefix = !isWordLike
      }
      if (isWordLike) prefix = false
    }
  } else {
    for (const match of text.matchAll(/\S+/gu)) spans.push({ start: match.index, end: match.index + match[0].length, through: 0 })
  }
  let weight = 0
  for (const word of spans) { weight += word.end - word.start; word.through = weight }
  if (recentWords.size >= 8) recentWords.delete(recentWords.keys().next().value!)
  recentWords.set(text, spans)
  return spans
}

/** Splits forming words into the ones heard for sure and the uncertain tail. */
export function splitCodevalancheVoiceFormingWords(text: string, settled: boolean): { sure: string; tail: string } {
  if (settled) return { sure: text, tail: "" }
  const words = voiceWords(text)
  const cut = words.length > UNCERTAIN_TAIL_WORDS ? words[words.length - UNCERTAIN_TAIL_WORDS]!.start : 0
  return { sure: text.slice(0, cut), tail: text.slice(cut) }
}

/**
 * Whether a waiting or handed utterance is already on screen as a real
 * message: the pending prompt, or the newest user message once it is written.
 */
export function isCodevalancheVoiceUtteranceShown(text: string, shown: readonly ShownVoiceMessage[]): boolean {
  const key = normalizeCodevalancheVoiceModeText(text)
  return shown.some(candidate => {
    const body = typeof candidate === "string" ? candidate : candidate?.text
    return body != null && normalizeCodevalancheVoiceModeText(stripCodevalancheVoiceTurnInstruction(body)) === key
  })
}

/**
 * What the live bubbles draw: the finished utterances not yet on screen as a
 * real message, then the words forming. A handed utterance is held until the
 * chat draws it as the sent message (or the hold runs out), and once drawn it
 * is never drawn here again, even when that message moves on (pending →
 * written): one message, never two.
 */
export function planCodevalancheVoiceLiveBubbles(
  ownerId: string | null,
  live: CodevalancheVoiceModeLiveSnapshot,
  shownUserTexts: readonly ShownVoiceMessage[],
  now: number,
  shownHanded: Set<string> = handedShown,
): { finals: string[]; finalKeys?: string[]; forming: CodevalancheVoiceModeLiveSnapshot["forming"] } {
  if (live.submissions) {
    const active = new Set(live.submissions.map(row => row.submissionToken))
    for (const token of shownHanded) if (!active.has(token)) shownHanded.delete(token)
    if (!active.size) return { finals: [], finalKeys: [], forming: live.forming }
    // The same queue/pending/persisted row can appear in multiple projections.
    // Match its capture time as well as its words, so an older repeat cannot
    // hide the next utterance and two renders cannot claim two receipts.
    const captureTimes = new Set(live.submissions.map(row => row.capturedAt))
    const visible = new Set(shownUserTexts.flatMap(row => row && typeof row !== "string" && row.createdAt && captureTimes.has(row.createdAt)
      ? [row.createdAt + "\u0000" + normalizeCodevalancheVoiceModeText(stripCodevalancheVoiceTurnInstruction(row.text))] : []))
    const remaining = live.submissions.filter(row => {
      const signature = row.capturedAt + "\u0000" + normalizeCodevalancheVoiceModeText(row.text)
      if (visible.delete(signature)) {
        if (row.handedAt !== null) shownHanded.add(row.submissionToken)
        return false
      }
      return !shownHanded.has(row.submissionToken) && (row.handedAt === null || now - row.handedAt < CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS)
    })
    return { finals: remaining.map(row => row.text), finalKeys: remaining.map(row => row.submissionToken), forming: live.forming }
  }
  const handedKey = live.handed ? `${ownerId}\u0000${live.handed.at}` : null
  if (handedKey && isCodevalancheVoiceUtteranceShown(live.handed!.text, shownUserTexts)) shownHanded.add(handedKey)
  const handed = live.handed && handedKey && !shownHanded.has(handedKey)
    && now - live.handed.at < CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS ? live.handed.text : null
  const waiting = live.waiting.filter(text => !isCodevalancheVoiceUtteranceShown(text, shownUserTexts))
  return { finals: handed && !waiting.includes(handed) ? [handed, ...waiting] : waiting, forming: live.forming }
}

export function publishCodevalancheVoiceModeLive(ownerId: string, snapshot: CodevalancheVoiceModeLiveSnapshot | null) {
  if (sameSnapshot(live.get(ownerId), snapshot)) return
  if (snapshot) live.set(ownerId, snapshot)
  else live.delete(ownerId)
  notify()
}

export function useCodevalancheVoiceModeLive(ownerId: string | null): CodevalancheVoiceModeLiveSnapshot | null {
  return useSyncExternalStore(subscribe, () => (ownerId ? live.get(ownerId) ?? null : null), () => null)
}

/**
 * Voice mode is running for this conversation: a new, still empty one shows
 * the chat instead of the start page, so the words being said have their
 * place to form (layout only; the draft is still sent as a new conversation).
 */
export function useCodevalancheVoiceModeShowsChat(ownerId: string | null): boolean {
  return useSyncExternalStore(subscribe, () => ownerId !== null && live.has(ownerId), () => false)
}

// ---------------------------------------------------------------------------
// The lit words. The speaker reports each chunk of the spoken summary as its
// audio really starts and ends (`onPlaybackProgress`), with the chunk's real
// length when it knows it. Inside a chunk the words are spread by their
// length, so a long word takes longer to light than a short one.
// ---------------------------------------------------------------------------

export type CodevalancheVoiceKaraokeChunk = {
  readonly text: string
  readonly wordCount?: number
  readonly startedAt: number
  readonly durationMs: number
  /** "cut" freezes the chunk where the voice stopped. */
  readonly said: "playing" | "done" | "cut"
  readonly cutAt: number | null
}

export type CodevalancheVoiceKaraoke = {
  readonly replyId: string
  readonly chunks: ReadonlyArray<CodevalancheVoiceKaraokeChunk | undefined>
  /** The voice stopped before the end: what was heard stays lit until the next message. */
  readonly stopped: boolean
}

export type CodevalancheVoiceKaraokeEvent = {
  readonly replyId: string
  readonly chunkIndex: number
  readonly text: string
  readonly state: "started" | "completed" | "interrupted"
  readonly durationMs?: number
}

/** About fifteen characters a second at rate 1, for a speaker that cannot say how long a chunk is. */
const ESTIMATED_MS_PER_CHAR = 65

export function estimateCodevalancheVoiceChunkMs(text: string, rate = 1): number {
  return Math.max(400, text.length * ESTIMATED_MS_PER_CHAR / Math.max(0.5, rate))
}

export function advanceCodevalancheVoiceKaraoke(
  current: CodevalancheVoiceKaraoke | null,
  event: CodevalancheVoiceKaraokeEvent,
  now: number,
  rate = 1,
): CodevalancheVoiceKaraoke {
  const base = current && current.replyId === event.replyId ? current : { replyId: event.replyId, chunks: [], stopped: false }
  const chunks = [...base.chunks]
  const previous = chunks[event.chunkIndex]
  if (event.state === "started") {
    const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs > 0
      ? event.durationMs : estimateCodevalancheVoiceChunkMs(event.text, rate)
    chunks[event.chunkIndex] = { text: event.text, wordCount: voiceWords(event.text).length, startedAt: now, durationMs, said: "playing", cutAt: null }
    return { replyId: base.replyId, chunks, stopped: false }
  }
  if (!previous) return base
  if (event.state === "completed") {
    chunks[event.chunkIndex] = { ...previous, said: "done", cutAt: null }
    return { replyId: base.replyId, chunks, stopped: base.stopped }
  }
  if (previous.said === "done") return { ...base, stopped: true }
  chunks[event.chunkIndex] = { ...previous, said: "cut", cutAt: previous.cutAt ?? now }
  return { replyId: base.replyId, chunks, stopped: true }
}

/** Words of `text` lit when `fraction` of its audio has played: a word lights as it begins. */
export function countCodevalancheVoiceWordsLitAt(text: string, fraction: number): number {
  const list = voiceWords(text)
  const total = list.at(-1)?.through ?? 0
  if (total === 0 || fraction <= 0) return 0
  if (fraction >= 1) return list.length
  const cursor = fraction * total
  return list.findIndex(word => word.through >= cursor) + 1
}

/** How many words of the spoken summary have been said by `now`. */
export function countCodevalancheVoiceKaraokeWords(karaoke: CodevalancheVoiceKaraoke, now: number): number {
  let lit = 0
  for (const chunk of karaoke.chunks) {
    if (!chunk) continue
    if (chunk.said === "done") { lit += chunk.wordCount ?? voiceWords(chunk.text).length; continue }
    const until = chunk.said === "cut" ? chunk.cutAt ?? now : now
    lit += countCodevalancheVoiceWordsLitAt(chunk.text, (until - chunk.startedAt) / chunk.durationMs)
  }
  return lit
}

/** Freeze the estimated word position at the cut, not when ASR later finishes. */
export function interruptedVoicePlace(karaoke: CodevalancheVoiceKaraoke | null, latest?: string) {
  if (!karaoke?.stopped || karaoke.replyId !== latest) return undefined
  const part = Number(/#voice-([1-9]\d*)$/u.exec(latest)?.[1] ?? 1)
  const words = countCodevalancheVoiceKaraokeWords(karaoke, 0)
  return words > 0 && Number.isSafeInteger(part) ? { part, words } : undefined
}

/** The first words the summary is said with, to find its paragraph on screen. */
export function readCodevalancheVoiceKaraokeOpening(karaoke: CodevalancheVoiceKaraoke): string {
  const first = karaoke.chunks.find(Boolean)
  if (!first) return ""
  const words = voiceWords(first.text)
  return words.length ? first.text.slice(words[0]!.start, words[Math.min(4, words.length) - 1]!.end) : ""
}

/**
 * Where the not-yet-said part of `paragraph` starts, after `litWords` words,
 * as a character offset (the paragraph's length when every word is said).
 */
export function planCodevalancheVoiceKaraokeBoundary(paragraph: string, litWords: number): number {
  const words = voiceWords(paragraph)
  if (litWords <= 0) return words[0]?.start ?? paragraph.length
  return words[litWords - 1]?.end ?? paragraph.length
}

export function setCodevalancheVoiceKaraoke(ownerId: string, karaoke: CodevalancheVoiceKaraoke | null) {
  if ((karaokeByOwner.get(ownerId) ?? null) === karaoke) return
  if (karaoke) karaokeByOwner.set(ownerId, karaoke)
  else karaokeByOwner.delete(ownerId)
  notify()
}

export function useCodevalancheVoiceKaraoke(ownerId: string | null): CodevalancheVoiceKaraoke | null {
  return useSyncExternalStore(subscribe, () => (ownerId ? karaokeByOwner.get(ownerId) ?? null : null), () => null)
}
