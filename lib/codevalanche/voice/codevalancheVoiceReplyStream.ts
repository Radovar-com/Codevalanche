/**
 * Sentence streaming for the voice loop (realtime voice layer, phase 1,
 * 2026-09-06): which sentences of a reply that is STILL BEING WRITTEN can be
 * spoken now, and which of them are new since the last look.
 *
 * WHY. Waiting for the whole answer before the first syllable is the longest
 * silence in the loop — ten seconds and more on a thoughtful reply. The
 * assistant on a phone starts speaking on the first sentence; so does this.
 * The rule is conservative on purpose: a sentence is spoken only once it has
 * ENDED (a terminator followed by a space or the end of the text), a code
 * fence that is still open holds everything after it, and the last fragment
 * of an unfinished reply is never spoken early.
 *
 * Pure and prefix-based. Streaming text grows by appending; the sentences
 * already handed to the speaker are compared with the current list and only
 * the tail is new. A rewrite — the model's text changing behind a sentence
 * already spoken — is reported, not hidden, and the rest is spoken from the
 * first sentence that differs.
 */

import { endsCodevalancheVoiceSentence, isCodevalancheVoiceTrailingPeriodAmbiguous, splitCodevalancheVoiceSentences } from "./codevalancheVoiceSpeechSynthesis.ts"

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/

/**
 * Markdown safe to prepare for speech while it is still arriving: everything
 * before an unclosed code fence. The fence itself is spoken ("Code block")
 * only once it closes, by the same preparer the finished reply goes through.
 */
export function holdCodevalancheVoiceStreamingMarkdown(markdown: string, complete: boolean): string {
  const text = String(markdown ?? "")
  if (complete) return text
  const lines = text.split(/\r?\n/)
  let openAt = -1
  let marker = ""
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const match = FENCE_OPEN.exec(line)
    if (!match) continue
    if (openAt === -1) {
      openAt = index
      marker = match[1]!
    } else if (match[1]!.startsWith(marker) && line.trim() === match[1]) {
      openAt = -1
      marker = ""
    }
  }
  if (openAt === -1) return text
  return lines.slice(0, openAt).join("\n")
}

/**
 * The sentences of prepared speech text that may be spoken: all of them once
 * the reply is complete; otherwise every sentence but an unterminated tail.
 */
export function readyCodevalancheVoiceReplySentences(prepared: string, complete: boolean): string[] {
  const sentences = splitCodevalancheVoiceSentences(prepared)
  if (complete || sentences.length === 0) return sentences
  const last = sentences[sentences.length - 1]!
  return endsCodevalancheVoiceSentence(last) && !isCodevalancheVoiceTrailingPeriodAmbiguous(last) ? sentences : sentences.slice(0, -1)
}

export type CodevalancheVoiceReplyAppendPlan = {
  /** Sentences the speaker has not been handed yet, in order. */
  readonly append: readonly string[]
  /** The sentences the speaker now holds, for the next comparison. */
  readonly consumed: readonly string[]
  /** True when a sentence already handed over changed under us. */
  readonly rewritten: boolean
}

export function planCodevalancheVoiceReplyAppend(
  consumed: readonly string[],
  ready: readonly string[],
): CodevalancheVoiceReplyAppendPlan {
  let shared = 0
  while (shared < consumed.length && shared < ready.length && consumed[shared] === ready[shared]) shared += 1
  const rewritten = shared < consumed.length
  return { append: ready.slice(shared), consumed: ready, rewritten }
}
