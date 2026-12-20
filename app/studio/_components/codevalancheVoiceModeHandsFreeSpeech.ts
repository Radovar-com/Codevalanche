/**
 * Hands-free voice mode: what is said for a reply, and which language a
 * phrase is heard in. Taken out of `useCodevalancheVoiceMode.ts` (30 Oct
 * 2026) so the hook stays the executor of effects and these decisions stay
 * readable on their own.
 */

import {
  normalizeCodevalancheVoiceLanguageTag,
  prepareCodevalancheVoiceSpeechText,
  type CodevalancheVoiceSpeechStream,
} from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import { planCodevalancheVoiceReplyAppend, readyCodevalancheVoiceReplySentences } from "@/lib/codevalanche/voice/codevalancheVoiceReplyStream.ts"
import { CODEVALANCHE_VOICE_BLOCK_MAX_WORDS, planCodevalancheVoiceFallbackSpeech, readCodevalancheVoiceBlock } from "@/lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS, judgeCodevalancheVoiceHandsFreeLanguage } from "@/lib/codevalanche/voice/codevalancheVoiceHandsFreeLanguage.ts"
import {
  readCodevalancheRememberedConversationLanguage, readCodevalancheRememberedDictationLanguage, rememberCodevalancheConversationLanguage,
} from "@/lib/codevalanche/voice/codevalancheVoiceDictationLanguageMemory.ts"
import { CODEVALANCHE_VOICE_TRACE_PAUSE_MS, summarizeCodevalancheVoiceTurnTimes, type CodevalancheVoiceTrace } from "@/lib/codevalanche/voice/codevalancheVoiceTrace.ts"
import { reportCodevalancheStudioVoiceTurn } from "./codevalancheStudioPageHeartbeatModel.ts"
import { readCodevalancheStudioFormattingLocale } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { resolveCodevalancheVoiceSpokenPhrases } from "./codevalancheVoiceSpokenPhrases.ts"

type Reply = { readonly text: string; readonly complete: boolean }

/**
 * What hands-free mode says for a reply: its `<voice>` block, or — for a reply
 * that has none — its first prose sentences and "the details are on screen",
 * in the language the person spoke. Null while that cannot be decided yet: the
 * block may still be arriving, or the reply without one is not finished.
 *
 * `growing` (a speaker that streams): a block still being written is said from
 * its first ended sentence; `final` tells whether more of it may follow.
 */
export function readCodevalancheVoiceModeSpokenSpeech(
  reply: Reply,
  languageTag: string | null,
  growing: boolean,
): { readonly text: string; readonly final: boolean } | null {
  const reading = readCodevalancheVoiceBlock(reply.text, reply.complete)
  if (reading.kind === "block") return { text: reading.spoken, final: true }
  if (reading.kind === "growing") return growing ? { text: reading.spoken, final: false } : null
  if (reading.kind === "pending" || !reply.complete) return null
  const fallback = planCodevalancheVoiceFallbackSpeech(reply.text, resolveCodevalancheVoiceSpokenPhrases(languageTag))
  return fallback === null ? null : { text: fallback, final: true }
}

export function readCodevalancheVoiceModeSpokenReply(reply: Reply, languageTag: string | null, growing = false): string | null {
  return readCodevalancheVoiceModeSpokenSpeech(reply, languageTag, growing)?.text ?? null
}

// The block reader already bounds the reply and the no-block summary.
// The generic reader's 1,200 characters can otherwise cut a technical
// explanation a second time. Keep a character bound for unspaced text.
export function prepareCodevalancheVoiceModeSpeechText(text: string): string {
  return prepareCodevalancheVoiceSpeechText(text, { maxChars: CODEVALANCHE_VOICE_BLOCK_MAX_WORDS * 10 })
}

/** A reply being said through a stream; `growing` while its spoken block is still being written. */
export type CodevalancheVoiceModeOpenStream = {
  readonly replyId: string
  readonly stream: CodevalancheVoiceSpeechStream
  readonly consumed: readonly string[]
  readonly growing: boolean
}

/**
 * Starts saying a reply through `stream`: everything the spoken block holds
 * now, finished at once when the block is whole. A block still being written
 * is said from its first ended sentence; `continueCodevalancheVoiceModeStream`
 * adds the rest as it ends.
 */
export function startCodevalancheVoiceModeStream(
  replyId: string, stream: CodevalancheVoiceSpeechStream, reply: Reply, languageTag: string | null,
): CodevalancheVoiceModeOpenStream {
  const speech = readCodevalancheVoiceModeSpokenSpeech(reply, languageTag, true)
    ?? readCodevalancheVoiceModeSpokenSpeech({ text: reply.text, complete: true }, languageTag, true)
  const final = speech?.final ?? true
  const ready = readyCodevalancheVoiceReplySentences(prepareCodevalancheVoiceModeSpeechText(speech?.text ?? ""), final)
  for (const sentence of ready) stream.append(sentence)
  if (final) stream.finish()
  return { replyId, stream, consumed: ready, growing: !final }
}

/**
 * The sentences of a growing block that ended since the last look, handed to
 * its stream, which is finished when the block closes or the reply ends. A
 * whole block is left as it is: the answer growing on screen after it adds
 * nothing to say.
 */
export function continueCodevalancheVoiceModeStream(
  open: CodevalancheVoiceModeOpenStream, reply: Reply, languageTag: string | null,
): CodevalancheVoiceModeOpenStream {
  if (!open.growing) return open
  const speech = readCodevalancheVoiceModeSpokenSpeech(reply, languageTag, true)
  if (!speech) return open
  const ready = readyCodevalancheVoiceReplySentences(prepareCodevalancheVoiceModeSpeechText(speech.text), speech.final)
  const plan = planCodevalancheVoiceReplyAppend(open.consumed, ready)
  for (const sentence of plan.append) open.stream.append(sentence)
  if (speech.final) open.stream.finish()
  return { ...open, consumed: plan.consumed, growing: !speech.final }
}

type Slot<T> = { current: T }

/** The hook's language refs: the conversation's language, the trusted ones, the one the last partial named. */
export type CodevalancheVoiceModeLanguageRefs = {
  readonly language: Slot<string | null>
  readonly trusted: Slot<Set<string> | null>
  readonly partial: Slot<string | null>
}

/**
 * Settles the language of one decoded phrase (`codevalancheVoiceHandsFreeLanguage.ts`)
 * and moves the refs. A short or unsure phrase the engine placed in a language
 * nobody spoke here is decoded again, through `redecode`, in the conversation's
 * language ("ce model ești?" came back as Russian); a partial only declines
 * to move the language. Resolves to the result to use, or null when the work
 * was abandoned during the second decode.
 */
export async function settleCodevalancheVoiceModeLanguage<R extends { readonly text: string; readonly detectedLanguage?: string | null; readonly detectedLanguageConfidence?: number | null }>(input: {
  readonly refs: CodevalancheVoiceModeLanguageRefs
  readonly result: R
  readonly partial: boolean
  readonly durationMs: number
  redecode(languageTag: string): Promise<R | null>
  current(): boolean
}): Promise<R | null> {
  const { refs, partial } = input
  let result = input.result
  // The language the last voice conversation was held in is trusted too: a short first phrase in it ("Salut, mă
  // auzi?") is kept as the engine named it, not decoded again in the interface's language.
  refs.trusted.current ??= new Set([
    readCodevalancheRememberedConversationLanguage(globalThis), readCodevalancheRememberedDictationLanguage(globalThis), readCodevalancheStudioFormattingLocale(),
  ].map(tag => normalizeCodevalancheVoiceLanguageTag(tag)).filter((tag): tag is string => Boolean(tag)))
  const verdict = judgeCodevalancheVoiceHandsFreeLanguage({
    detected: result.detectedLanguage, current: refs.language.current, trusted: refs.trusted.current, durationMs: input.durationMs,
    text: result.text, confidence: result.detectedLanguageConfidence,
  })
  if (partial) {
    refs.partial.current = result.detectedLanguage ?? null
    // Suppress untrusted foreign-language partials rather than flashing garbled
    // text in another script on screen before the final decode settles it.
    if (verdict.kind === "redecode") return null
  } else if (verdict.kind === "redecode") {
    const again = await input.redecode(verdict.language).catch(() => null)
    if (!input.current()) return null
    if (again?.text.trim()) result = { ...again, detectedLanguage: verdict.language }
  } else if (verdict.trust && verdict.language) {
    refs.trusted.current.add(verdict.language)
  }
  if (!partial) refs.partial.current = null
  // The engine's own answer decides which voice reads the reply, so a
  // Romanian question is not answered in an American accent.
  if (verdict.kind === "keep") refs.language.current = verdict.language ?? refs.language.current
  else if (!partial) refs.language.current = verdict.language
  return result
}

/**
 * The language a clip is sent to the engine in, as fields of its request: the
 * conversation's own for a clip too short to tell a language from, none (the
 * engine detects) for a longer one, where a person who changed language is
 * followed. Before the agent has answered in this voice conversation, a short
 * clip is sent in the last voice conversation's language, when there was one.
 *
 * WHY (measured 11 Nov 2026, whisper-server 1.9.2, four clips, three runs
 * each): with the language given a decode is one encoder pass; left to detect
 * it is two (8.0 s against 15.9 s on a busy CPU, the same ratio on every
 * clip). Every hands-free phrase was sent with no language, so every "da",
 * "nu" and "stop" paid double, and it is on those that detection goes wrong
 * (0.587 for "Ce oră este?"; "Auzi, ce model ești?" once came back as Russian).
 */
export function languageForCodevalancheVoiceModeClip(conversationLanguage: string | null, durationMs: number, startLanguage: string | null = null): { languageTag?: string } {
  // Owner incident 12 Nov 2026 ("Fonctionnaient"): before the agent had answered, the first short Romanian
  // phrases were left to the engine, came back German and French, the agent answered in French, and from
  // then on every short phrase was decoded as French. Until the agent answers, a short phrase is heard in
  // the language the last voice conversation was held in (`readCodevalancheVoiceModeStartLanguage`), whatever
  // language that is; with none remembered the engine still detects. A long phrase is always left to it.
  const language = conversationLanguage ?? startLanguage
  return language && durationMs < CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS ? { languageTag: language } : {}
}

/**
 * The language voice mode starts in before anyone has spoken here: the one
 * the last voice conversation was held in, when there was one. Its own short
 * sentences are prepared in it, so the acknowledgement of the very first turn
 * is in the person's language and not the interface's (owner, 11 Nov 2026).
 */
export function readCodevalancheVoiceModeStartLanguage(): string | null {
  return normalizeCodevalancheVoiceLanguageTag(readCodevalancheRememberedConversationLanguage(globalThis))
}

/** The agent answered in `language` (its spoken block names it): remembered for the next conversation. Returns it. */
export function rememberCodevalancheVoiceModeReplyLanguage(language: string | null): string | null {
  if (language) rememberCodevalancheConversationLanguage(globalThis, language)
  return language
}

/**
 * Speech was heard now; the last of this utterance was at `lastVoicedAt` (null when the utterance has just opened).
 * A pause the person went on after is marked, so the turn's times can say how long people pause inside a sentence.
 * Returns `now`, the new "last heard".
 */
export function noteCodevalancheVoiceModeSpeech(trace: Pick<CodevalancheVoiceTrace, "record">, lastVoicedAt: number | null, now: number): number {
  if (lastVoicedAt !== null && now - lastVoicedAt >= CODEVALANCHE_VOICE_TRACE_PAUSE_MS) trace.record("pause_resumed", { ms: Math.round(now - lastVoicedAt) }, now)
  return now
}

/** The reply's first sound just started: the times of its turn go to main.log (numbers only). */
export function reportCodevalancheVoiceModeTurnTimes(trace: Pick<CodevalancheVoiceTrace, "entries">): void {
  const times = summarizeCodevalancheVoiceTurnTimes(trace.entries())
  if (times) reportCodevalancheStudioVoiceTurn(times)
}
