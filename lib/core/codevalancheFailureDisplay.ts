/**
 * #191 (13 Oct 2026): one failure as three separate things -- the sentence the
 * person reads, in their language; an optional code line; and the technical
 * text (a server's words, an `Error.message`, a tool's output) for a collapsed
 * "Details". Measured (bug hunter, #191): the same pattern
 * `error instanceof Error ? error.message : <translated sentence>` sat on the
 * first steps and everyday actions, so the translated sentence was only the
 * fallback and the raw English, or a server code, was what the user of the Romanian interface
 * read. The sentence now always comes first; whatever the machine said travels
 * beside it in `detail`.
 *
 * Studio and Settings both render this shape (`CodevalancheStudioFailureText`,
 * `CodevalancheSettingsFailureText`), so neither has to know how the other
 * words a failure.
 */
export type CodevalancheFailureText = Readonly<{
  sentence: string
  code: string | null
  detail: string | null
}>

/** Display only: keep support markers in stored diagnostics, never in UI advice. */
export function formatCodevalancheVisibleFailureSentence(sentence: string, fallback: string | (() => string)): string {
  // New-user audit #4: "(CV-PR-105)" is a code too, not only "[CV-RUN-001]".
  const withoutCodes = sentence.replace(/[[(]?\bCV-[A-Z0-9]+(?:-[A-Z0-9_]+)+\b[\])]?/gu, "")
  if (withoutCodes === sentence) return sentence
  const visible = withoutCodes.replace(/[ \t]{2,}/gu, " ")
    .replace(/[ \t]+([.!?,;:،؛。！？])/gu, "$1")
    .replace(/^\s*[:;,–—-]\s*/u, "").trim()
  return /[\p{L}\p{N}]/u.test(visible) ? visible : typeof fallback === "function" ? fallback() : fallback
}
