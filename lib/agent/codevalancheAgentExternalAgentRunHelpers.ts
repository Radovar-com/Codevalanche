import { redactAgentDiagnosticText as redactExternalAgentDiagnosticText, redactSecretLikeJsonLines } from "./codevalancheSecretLikeRedaction.ts"
import type {
  CodevalancheAgentExternalAgentDiffArtifact,
} from "./codevalancheAgentExternalAgentRun.ts"

export function buildSyntheticDiffArtifact(
  files: Record<string, string>,
  plannedWrites: Record<string, string>,
): CodevalancheAgentExternalAgentDiffArtifact {
  const content = Object.entries(plannedWrites)
    .map(([relativePath, nextContent]) => `--- a/${relativePath}\n+++ b/${relativePath}\n@@\n-${files[relativePath] || ""}\n+${nextContent}\n`)
    .join("")
  return {
    artifactId: "diff_synthetic",
    format: "unified_diff",
    content,
  }
}

/**
 * Redacts credentials an external agent's child process can write to its own
 * output before that output is streamed, stored as evidence, or returned in a
 * diagnostic.
 *
 * THE SHAPES ARE PROVIDER-SPECIFIC AND MUST BE KEPT SO. `sk-` is an
 * OpenAI/Anthropic prefix and `ghp_` a GitHub one; neither appears in any
 * Google credential. The Gemini providers authenticate with a
 * Google account, so their real spill shapes are the API key (`AIza…`), the
 * OAuth access token (`ya29.…`), the OAuth refresh token (`1//…`) and the
 * OAuth client secret (`GOCSPX-…`) — none of which the first three rules
 * touch. A credential named by its JSON key is covered by the last rule
 * regardless of the value's shape, because an opaque session token has no
 * prefix to match on.
 *
 * Only the `KEY=value` rule is anchored on a NAME. Every other rule is
 * anchored on the VALUE, so renaming the variable that carries a secret does
 * not restore the leak.
 */
export function redactExternalAgentText(text: string, knownSecrets?: readonly string[]): string {
  return redactSecretLikeJsonLines(text, { policy: "provider", keyRule: true, knownSecrets })
}

export { redactExternalAgentDiagnosticText }

/** Bounded stderr state retains no PEM body, even when a child splits its headers or exceeds the tail budget. */
export function createExternalAgentDiagnosticTail(maxChars = 8_000) {
  const begin = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/i
  const end = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/i
  let pending = "", tail = "", privateKey = false
  const publish = (text: string) => {
    const safe = redactExternalAgentDiagnosticText(text)
    tail = `${tail}${safe}`.slice(-maxChars)
    return safe
  }
  const partialMarker = (text: string, marker: string) => {
    const folded = text.toUpperCase()
    for (let length = Math.min(marker.length - 1, text.length); length > 0; length--) {
      if (folded.endsWith(marker.slice(0, length))) return text.slice(-length)
    }
    return ""
  }
  const privateEndCarry = (text: string) => {
    const at = text.toUpperCase().lastIndexOf("-----END ")
    const candidate = at < 0 ? "" : text.slice(at)
    return candidate && /^[A-Z0-9 -]*$/i.test(candidate) && candidate.length <= maxChars
      ? candidate : partialMarker(text, "-----END ")
  }
  // A long line can be clipped inside an opener ("-----BEGIN PRIV"); the whole
  // partial header is held back, or the next chunk's body would pass as text.
  const privateBeginCarry = (text: string) => {
    const at = text.toUpperCase().lastIndexOf("-----BEGIN ")
    const candidate = at < 0 ? "" : text.slice(at)
    return candidate && /^-----BEGIN [A-Z0-9 ]*-{0,4}$/i.test(candidate) && candidate.length <= 64
      ? candidate : partialMarker(text, "-----BEGIN ")
  }
  const preview = () => privateKey ? "" : redactExternalAgentDiagnosticText(pending)
  return {
    append(chunk: unknown) {
      pending += String(chunk)
      let emitted = ""
      while (pending) {
        if (privateKey) {
          const closed = end.exec(pending)
          if (!closed) { pending = privateEndCarry(pending); break }
          pending = pending.slice(closed.index + closed[0].length)
          privateKey = false
          continue
        }
        const opened = begin.exec(pending)
        if (opened) {
          emitted += publish(`${pending.slice(0, opened.index)}[REDACTED]`)
          pending = pending.slice(opened.index + opened[0].length)
          privateKey = true
          continue
        }
        const newline = pending.indexOf("\n")
        if (newline >= 0) {
          emitted += publish(pending.slice(0, newline + 1))
          pending = pending.slice(newline + 1)
          continue
        }
        if (pending.length > maxChars) {
          // Private-key recognition precedes clipping. Keep only a possible
          // split opener; the retained tail itself has already been masked.
          const carry = privateBeginCarry(pending)
          emitted += publish(pending.slice(0, pending.length - carry.length))
          pending = carry
        }
        break
      }
      return emitted
    },
    finish() {
      const safe = privateKey ? "" : publish(pending)
      pending = ""
      return safe
    },
    text() { return `${tail}${preview()}`.slice(-maxChars).trim() },
  }
}

export function appendExternalAgentDiagnosticTail(message: string, stderrTail: string): string {
  const safeMessage = redactExternalAgentDiagnosticText(message)
  const safeTail = redactExternalAgentDiagnosticText(stderrTail).trim()
  return safeTail ? `${safeMessage}\n\nstderr tail:\n${safeTail}` : safeMessage
}
