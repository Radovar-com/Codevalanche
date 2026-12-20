import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/**
 * What a tool wrote as its output, from either place a line of it can be (#139).
 *
 * Up to 12 Oct 2026 the Codex route wrote every semantic line TWICE: as a
 * `tool.stdout` chunk and as `evidence.added` (`stream_json`) -- about 30% of
 * the journal's new bytes, plus one audit entry each. It now writes the line
 * once, as evidence marked `stdoutLine: true`. A reader of stdout lines reads
 * both through here: an older run's UNMARKED evidence is not returned (its
 * stdout copy is), and a newer run has no stdout copy, so each line is read
 * exactly once in either history. Readers of evidence are unchanged.
 */
export function readCodevalancheAgentToolOutputText(event: CodevalancheAgentEvent): string | null {
  // The kind first: no other event's payload is opened (the light core reads no transcript payloads).
  if (event.kind !== "tool.stdout" && event.kind !== "evidence.added") return null
  const payload = event.payload as { chunk?: unknown; content?: unknown; stdoutLine?: unknown } | null
  if (event.kind === "tool.stdout") return typeof payload?.chunk === "string" ? payload.chunk : null
  return payload?.stdoutLine === true && typeof payload.content === "string" ? payload.content : null
}
