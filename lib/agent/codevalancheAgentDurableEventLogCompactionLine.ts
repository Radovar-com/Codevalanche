import { recordCodevalancheAgentDurableIdCounter } from "./codevalancheAgentDurableEventLogIdCounters.ts"
import type { CodevalancheJournalSecretMasker } from "./codevalancheAgentJournalSecretMask.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

type LinePlan =
  | { action: "keep" }
  | { action: "rewrite"; next: CodevalancheAgentEvent; archiveLine: string | null; masked: boolean }

/**
 * What a pass remembers between lines, in journal order: Claude's file-writing
 * tool uses, so the `tool_result` that says each one worked is kept with it.
 */
export type CodevalancheAgentJournalCompactionLineContext = { fileToolUseIds: Set<string> }

export function createCodevalancheAgentJournalCompactionLineContext(): CodevalancheAgentJournalCompactionLineContext {
  return { fileToolUseIds: new Set() }
}

/**
 * What one line of a finished, old run becomes. Exported for the tests that
 * pin the never-lose set; the compaction applies it only to eligible runs.
 *
 * KEPT, whole: every event that is not raw output (run, tool lifecycle,
 * approvals, plans, diffs, questions, summaries ...). Of the raw output, the
 * frames a later reader still needs: Codevalanche's own `codevalanche.*` /
 * `creator.*` lines (the streamed answer, the plan, context occupancy), the
 * session's identity (Claude `system`, Codex `thread/started`) and its final
 * `result`, and the record of which files the turn changed (Codex `fileChange`
 * items; Claude Write/Edit/MultiEdit/NotebookEdit uses and their results) --
 * the proposed diffs. ARCHIVED, leaving a stub: everything else in
 * `tool.stdout` / `tool.stderr` / `stream_json` evidence, and the byte-for-byte
 * `line` duplicate evidence used to carry.
 */
export function planCodevalancheAgentJournalCompactionLine(
  event: CodevalancheAgentEvent,
  masker: CodevalancheJournalSecretMasker,
  context: CodevalancheAgentJournalCompactionLineContext = createCodevalancheAgentJournalCompactionLineContext(),
): LinePlan {
  const masked = masker.maskEvent(event)
  const wasMasked = masked !== event
  const unchanged: LinePlan = wasMasked ? { action: "rewrite", next: masked, archiveLine: null, masked: true } : { action: "keep" }
  const stub = (payload: Record<string, unknown>, removed: readonly unknown[]): LinePlan => {
    // A removed string the id allocator counts would lower its counter on the
    // next walk; such a line stays whole (the allocator must never reuse an id).
    if (removed.some(isCountedId)) return unchanged
    return { action: "rewrite", next: { ...masked, payload: payload as CodevalancheAgentEvent["payload"] }, archiveLine: JSON.stringify(masked), masked: wasMasked }
  }
  if (event.kind === "tool.stdout" || event.kind === "tool.stderr") {
    const payload = masked.payload as { chunk?: unknown } & Record<string, unknown>
    if (typeof payload.chunk !== "string" || payload.chunk.length === 0) return unchanged
    const kept = event.kind === "tool.stderr" ? "" : keptOutputLines(payload.chunk)
    if (kept === payload.chunk) return unchanged
    return stub({ ...payload, chunk: kept }, [payload.chunk])
  }
  if (event.kind === "evidence.added") {
    const payload = masked.payload as { kind?: unknown; content?: unknown; line?: unknown } & Record<string, unknown>
    const { line: duplicate, ...withoutLine } = payload
    if (payload.kind === "stream_json" && typeof payload.content === "string" && payload.content.length > 0
      && !isKeptStreamFrame(payload.content, context)) {
      return stub({ ...withoutLine, content: "" }, [payload.content, duplicate])
    }
    if (duplicate !== undefined) return stub(withoutLine, [duplicate])
  }
  return unchanged
}

const COUNTED_ID_PROBE = new Map<string, number>()
function isCountedId(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 200) return false
  COUNTED_ID_PROBE.clear()
  recordCodevalancheAgentDurableIdCounter(COUNTED_ID_PROBE, value)
  return COUNTED_ID_PROBE.size > 0
}

function isOwnFormat(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith("codevalanche.") || value.startsWith("creator."))
}

/** The `codevalanche.*` / `creator.*` lines of a chunk, in order; every other line goes. */
function keptOutputLines(chunk: string): string {
  if (!chunk.includes("\"format\":\"codevalanche.") && !chunk.includes("\"format\":\"creator.")) return ""
  const kept: string[] = []
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("{")) continue
    try {
      if (isOwnFormat((JSON.parse(trimmed) as { format?: unknown }).format)) kept.push(line)
    } catch {
      // Not a whole JSON line: raw output.
    }
  }
  if (kept.length === 0) return ""
  return `${kept.join("\n")}${chunk.endsWith("\n") ? "\n" : ""}`
}

const CLAUDE_FILE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit"])

function isKeptStreamFrame(content: string, context: CodevalancheAgentJournalCompactionLineContext): boolean {
  let frame: Record<string, unknown>
  try {
    const parsed = JSON.parse(content) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
    frame = parsed as Record<string, unknown>
  } catch {
    return false
  }
  // Owner, 8 Nov 2026: Claude Code's live counters (117,000 `thinking_tokens`
  // frames, 69 MB) were kept for ever; a finished run's counters are archived.
  // `task_progress` stays: subagent transcripts read it.
  if (frame.type === "system") return frame.subtype !== "thinking_tokens" && frame.subtype !== "status"
  if (frame.format === "codevalanche.claude_command_tail.v1") return false
  if (frame.type === "result" || isOwnFormat(frame.format)) return true
  if (typeof frame.schema === "string" && isOwnFormat(frame.schema)) {
    // A harness semantic event: the thread's identity and completed file changes.
    if (frame.eventType === "thread/started") return true
    return (frame.eventType === "item/completed" || frame.eventType === "item.completed")
      && (content.includes("\"fileChange\"") || content.includes("\"file_change\""))
  }
  const message = frame.message && typeof frame.message === "object" ? frame.message as { content?: unknown } : null
  const blocks = Array.isArray(message?.content) ? message.content as Array<Record<string, unknown> | null> : []
  if (frame.type === "assistant") {
    let keep = false
    for (const block of blocks) {
      if (block?.type !== "tool_use" || typeof block.name !== "string" || !CLAUDE_FILE_TOOLS.has(block.name.toLowerCase())) continue
      if (typeof block.id === "string") context.fileToolUseIds.add(block.id)
      keep = true
    }
    return keep
  }
  if (frame.type === "user") {
    let keep = false
    for (const block of blocks) {
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && context.fileToolUseIds.delete(block.tool_use_id)) keep = true
    }
    return keep
  }
  return false
}
