// Stable identity for a message inside a long transcript.
//
// Scope is exactly what the transcript consumes today: an id a deep link can
// target. The programmatic scroll helpers that used to live here were removed
// rather than kept as speculative surface — an export with no caller is untested
// weight and an invitation to drift.
//
// Message ids come from providers and stores, so they are not guaranteed to be
// valid HTML id characters. Sanitizing alone would collide ("a/b" and "a:b" both
// become "a-b") and silently send a deep link to the wrong message; when
// sanitizing changes anything, a deterministic digest of the raw id is appended
// so distinct ids stay distinct.

export const TRANSCRIPT_MESSAGE_ANCHOR_PREFIX = "transcript-message-"

export function buildTranscriptMessageAnchorId(messageId: string): string {
  const raw = messageId.trim()
  if (raw.length === 0) return ""
  const sanitized = raw.replace(/[^A-Za-z0-9_-]+/g, "-")
  const suffix = sanitized === raw ? "" : `-${digestMessageId(raw)}`
  return `${TRANSCRIPT_MESSAGE_ANCHOR_PREFIX}${sanitized}${suffix}`
}

// FNV-1a, 32-bit. Chosen because it is tiny, dependency-free and identical in
// node and the browser — this digest only has to disambiguate sanitized ids, it
// is not a security boundary.
function digestMessageId(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}
