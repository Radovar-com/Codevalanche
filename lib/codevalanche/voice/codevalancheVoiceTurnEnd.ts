/**
 * Voice mode: does the person sound finished?
 *
 * Silence alone ends a turn after `turnEndSilenceMs` (700 ms by default). A
 * partial transcript with no closing mark at all ("My function is", "…și
 * apoi,", "ve sonra") is not finished, in any language: the engine ends a
 * finished sentence with one. The loop then waits longer
 * (`hesitationTurnEndSilenceMs`) before sending. The owner's first
 * conversation (30 Oct 2026) was cut into three messages at three such
 * breaths.
 *
 * NO WORD LIST OF ANY LANGUAGE (owner, 11 Nov 2026: "no hardcoding on
 * languages ... users of every nation"). Until then a list of Romanian and
 * English joining words ("și", "deci", "and", "um") stood here as a second
 * rule. It decided nothing the rule above did not already decide (a phrase
 * that stops on such a word has no closing mark; one that closes after it was
 * never held), and it was a rule two languages had and the others did not. It
 * is gone; what is left reads punctuation, which every language the engine
 * writes has.
 */

/**
 * True when the partial carries no closing mark: it stops on a bare word, a
 * comma, a dash or an ellipsis.
 */
export function endsWithoutCodevalancheVoiceClosingMark(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // Quotes and brackets may be nested and separated by spaces. Inspect the
  // punctuation inside them, including its full-width and half-width forms.
  const tail = trimmed.replace(/[\p{Quotation_Mark}\p{Pe}\s]+$/u, "").slice(-4).normalize("NFKC")
  // The little section mark (U+104A) can separate clauses like a comma,
  // although Unicode also permits a sentence break there.
  if (/(?:\.{2,}|\u104a)$/u.test(tail)) return true
  return !/\p{Sentence_Terminal}$/u.test(tail)
}

let wordBreaks: Intl.Segmenter | undefined

/**
 * True when a pause partial is a single opening word without an exclamation or
 * question mark (e.g. "Practic.", "Basically.", "Allora."): whisper often adds
 * a full stop after a lone thinking word, so giving it the hesitation window
 * keeps the real sentence together in any language without word lists.
 */
export function isCodevalancheVoiceShortOpeningPartial(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const stripped = trimmed.replace(/[\p{Quotation_Mark}\p{Pe}\s]+$/u, "").normalize("NFKC")
  if (/[!?！？؟]+$/u.test(stripped)) return false
  const words = stripped.replace(/[^\p{L}\p{N}\s'-]+/gu, " ").trim().split(/\s+/u).filter(Boolean)
  if (words.length !== 1) return false
  // Spaces alone cannot distinguish a thinking word from a whole sentence
  // written without spaces. Keep the cheap path for ordinary opening words.
  const word = words[0]!
  if (word.length >= 4 && /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u.test(word)
    && typeof Intl.Segmenter === "function") {
    let count = 0
    for (const part of (wordBreaks ??= new Intl.Segmenter(undefined, { granularity: "word" })).segment(word)) {
      if (part.isWordLike && ++count > 1) return false
    }
  }
  return true
}
