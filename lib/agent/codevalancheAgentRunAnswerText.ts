import type { AssistantDeltaLine } from "../generated/contracts/agent-message/run-notices.ts"
/**
 * F05 (owner, 9 Oct 2026): THE WORDS A NATIVE TURN WROTE, READ ONE WAY. The
 * provider's kept answer was read by the transcript (twice), the Studio
 * projection and the run steps; the streamed deltas were parsed and glued by
 * the Studio live and again, by a second parser, by the transcript rebuilding a
 * cut turn. One pure, browser-safe module now, so what the person watched and
 * what the conversation saves cannot drift apart.
 */

/** The provider's own record of the turn's answer, trimmed; "" when it kept none. */
export function readCodevalancheAgentProviderAnswer(output: unknown): string {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return ""
  const answer = (output as { assistantMessage?: unknown }).assistantMessage
  return typeof answer === "string" ? answer.trim() : ""
}

/** Provenance the native owner adds only after reading a provider's final record. */
export type CodevalancheNativeFinalAnswer = {
  schema: "codevalanche.native_final_answer.v1"
  source: "codex_final_answer" | "claude_result"
  toolCallId: string
  evidenceSeq: number
}

export function readCodevalancheAgentNativeFinalAnswer(output: unknown, toolCallId: string): CodevalancheNativeFinalAnswer | undefined {
  if (!readCodevalancheAgentProviderAnswer(output) || !toolCallId) return undefined
  const value = (output as { nativeFinalAnswer?: unknown }).nativeFinalAnswer
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.schema !== "codevalanche.native_final_answer.v1" || record.toolCallId !== toolCallId
    || record.source !== "codex_final_answer" && record.source !== "claude_result"
    || !Number.isSafeInteger(record.evidenceSeq) || (record.evidenceSeq as number) <= 0) return undefined
  return { schema: "codevalanche.native_final_answer.v1", source: record.source, toolCallId, evidenceSeq: record.evidenceSeq as number }
}

export type CodevalancheAssistantDelta = Pick<AssistantDeltaLine, "text" | "done" | "itemId">

const assistantDeltaFormat: AssistantDeltaLine["format"] = "codevalanche.assistant_delta.v1"

/** One `codevalanche.assistant_delta.v1` line, or null for anything else. */
export function parseCodevalancheAssistantDeltaLine(chunk: string): CodevalancheAssistantDelta | null {
  const line = chunk.trim()
  if (!line) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  return readCodevalancheAssistantDeltaValue(parsed)
}

/** The same delta contract after a caller has decoded its output line. */
export function readCodevalancheAssistantDeltaValue(value: unknown): CodevalancheAssistantDelta | null {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
  if (record?.format !== assistantDeltaFormat) return null
  const text = typeof record.text === "string" ? record.text : ""
  const itemId = typeof record.itemId === "string" && record.itemId.length > 0 ? record.itemId : null
  return { text, done: record.done === true, itemId }
}

/** Where a streamed answer is: the item of the last delta, and whether it holds text yet. */
export type CodevalancheAssistantDeltaSeam = { itemId: string | null; hasText: boolean }

/**
 * The text to append for a delta, with a paragraph break in front when it is
 * the first delta of a NEW item and the answer already holds text. Deltas of
 * the same item stay glued: a token boundary is not a paragraph boundary.
 * Mutates `seam` to remember the item for the next delta.
 */
export function appendCodevalancheAssistantDelta(
  seam: CodevalancheAssistantDeltaSeam,
  delta: Pick<CodevalancheAssistantDelta, "text" | "itemId">,
): string {
  if (!delta.text) return delta.text
  const startsNewItem = delta.itemId !== null && seam.itemId !== null && seam.itemId !== delta.itemId
  const text = startsNewItem && seam.hasText ? `\n\n${delta.text}` : delta.text
  if (delta.itemId !== null) seam.itemId = delta.itemId
  seam.hasText = true
  return text
}

/**
 * Every answer delta in a stretch of streamed output, joined exactly as the Studio joins them live.
 * `seam` carries the item across stretches read one after another.
 */
function joinCodevalancheAssistantDeltaText(
  streamed: string,
  seam: CodevalancheAssistantDeltaSeam = { itemId: null, hasText: false },
): string {
  let answer = ""
  for (const line of streamed.split("\n")) {
    const delta = parseCodevalancheAssistantDeltaLine(line)
    if (delta) answer += appendCodevalancheAssistantDelta(seam, delta)
  }
  return answer
}

/**
 * The same join over output chunks as they were journaled, without first concatenating them: only the
 * line still being completed is held, so the cost is the answer and one line, not the whole output.
 */
export function joinCodevalancheAssistantDeltaChunks(chunks: Iterable<string>): string {
  const seam: CodevalancheAssistantDeltaSeam = { itemId: null, hasText: false }
  let answer = ""
  let pending = ""
  for (const chunk of chunks) {
    pending += chunk
    const lineEnd = pending.lastIndexOf("\n")
    if (lineEnd < 0) continue
    answer += joinCodevalancheAssistantDeltaText(pending.slice(0, lineEnd), seam)
    pending = pending.slice(lineEnd + 1)
  }
  return answer + joinCodevalancheAssistantDeltaText(pending, seam)
}
