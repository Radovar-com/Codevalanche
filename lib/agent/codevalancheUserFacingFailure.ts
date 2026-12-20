import type { CodevalancheFailureText } from "../core/codevalancheFailureDisplay.ts"
import { redactSecretLikeJsonLines } from "./codevalancheSecretLikeRedaction.ts"

export { formatCodevalancheVisibleFailureSentence, type CodevalancheFailureText } from "../core/codevalancheFailureDisplay.ts"

/** Long enough for a git or CLI report, short enough to sit in a fold. */
export const CODEVALANCHE_FAILURE_DETAIL_MAX_LENGTH = 1200

const ANSI_ESCAPE = new RegExp(String.raw`\x1b\[[0-9;]*[A-Za-z]`, "g")

export function isCodevalancheFailureText(value: unknown): value is CodevalancheFailureText {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return typeof record.sentence === "string"
    && (record.code === null || typeof record.code === "string")
    && (record.detail === null || typeof record.detail === "string")
}

/**
 * Raw text as a fold may hold it: colour escapes dropped, secret-looking
 * values redacted, bounded. Null when nothing readable is left.
 */
export function readCodevalancheFailureTechnicalText(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const text = redactSecretLikeJsonLines(raw.replace(ANSI_ESCAPE, ""), { policy: "diagnostic", keyRule: true })
    .replace(/\r\n/g, "\n")
    .trim()
  if (!text) return null
  return text.length > CODEVALANCHE_FAILURE_DETAIL_MAX_LENGTH
    ? `${text.slice(0, CODEVALANCHE_FAILURE_DETAIL_MAX_LENGTH - 1)}…`
    : text
}

/** The technical lines of a failure, one per part, empty parts dropped. */
export function joinCodevalancheFailureDetail(...parts: ReadonlyArray<string | null | undefined>): string | null {
  const lines: string[] = []
  for (const part of parts) {
    const text = readCodevalancheFailureTechnicalText(part)
    if (text && !lines.includes(text)) lines.push(text)
  }
  return lines.length > 0 ? lines.join("\n") : null
}

/**
 * What a state holds for a failure: the bare sentence when nothing technical stands behind
 * it (a plain string renders everywhere), else the worded failure with its Details.
 */
export function toCodevalancheFailureNotice(failure: CodevalancheFailureText): CodevalancheFailureText | string {
  return failure.detail || failure.code ? failure : failure.sentence
}

/**
 * An error whose message is already a sentence in the reader's language (the
 * code that threw it chose the words), with the technical text kept apart.
 * `presentCodevalancheFailure` shows its sentence as it is instead of the
 * caller's fallback.
 */
export class CodevalancheReadableError extends Error {
  readonly failure: CodevalancheFailureText

  constructor(sentence: string, detail?: string | null, code?: string | null) {
    super(sentence)
    this.name = "CodevalancheReadableError"
    this.failure = { sentence, code: code ?? null, detail: joinCodevalancheFailureDetail(detail) }
  }
}

/**
 * Whatever a catch received, as a failure a person can read: the error's own
 * `failure` when it carries one (`CodevalancheReadableError`, a Studio request
 * error), else `fallbackSentence` -- the caller's already translated words --
 * with the error's text as `detail`. A text that only repeats the sentence is
 * not a detail.
 */
export function presentCodevalancheFailure(
  cause: unknown,
  fallbackSentence: string,
  /** `replaceOwnSentence`: the caller names the action more exactly than the error's own sentence does. */
  options: { readonly replaceOwnSentence?: boolean } = {},
): CodevalancheFailureText {
  const carried = cause && typeof cause === "object" ? (cause as { failure?: unknown }).failure : undefined
  if (isCodevalancheFailureText(carried)) return options.replaceOwnSentence ? { ...carried, sentence: fallbackSentence } : carried
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : null
  const detail = joinCodevalancheFailureDetail(raw)
  return { sentence: fallbackSentence, code: null, detail: detail === fallbackSentence.trim() ? null : detail }
}
