import type { RunSteps } from "../generated/contracts/workspace-routes/workspace-reads.ts"

type NativeStep = RunSteps["steps"][number]
import {
  RUN_STEPS_FORMAT, RUN_ANSWER_MARK_CHARS,
  STEP_MAX_ROWS, STEP_OUTPUT_LINES, STEP_LINE_CHARS, STEP_LABEL_CHARS, STEP_SNAPSHOT_OUTPUT_CHARS,
  STEP_NARRATION_ITEMS, STEP_NARRATION_CHARS, STEP_SNAPSHOT_NARRATION_CHARS,
  STEP_SUBAGENT_TEXT_CHARS, STEP_REVIEW_RATIONALE_CHARS,
} from "../generated/contracts/wire-constants/wire-constants.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunLimitNote } from "./codevalancheAgentRunLimitPolicy.ts"

export const CODEVALANCHE_AGENT_RUN_STEPS_FORMAT = RUN_STEPS_FORMAT

/** Native wording projection; approved-review notifications are not warnings. */
export function readCodevalancheNativeHarnessWarning(eventType: string, raw: Record<string, unknown>): string | null {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : ""
  const message = eventType === "configWarning" || eventType === "deprecationNotice"
    ? [text(raw.summary), text(raw.details)].filter(Boolean).join("\n") : text(raw.message)
  if (!message || (eventType === "guardianWarning" && /^Automatic approval review approved\b/u.test(message))) return null
  // f105 (20 Nov 2026): Codex's note that it has no catalogue entry for the model
  // (a local server, a custom provider) is for its own log, not a step of the turn.
  return CODEX_FALLBACK_MODEL_METADATA.test(message) ? null : message
}
const CODEX_FALLBACK_MODEL_METADATA = /^Model metadata for `[^`\n]*` not found\b/u

/**
 * F2 (owner, 14 Oct 2026): the identity of a native warning's words, so the
 * same words are said once. Codex 0.156.1 says a configuration warning when
 * its app-server starts (`configWarning`, the whole text in `summary`) and the
 * same words when the thread starts (`warning`, in `message`); spacing is the
 * only difference a reader would not see.
 */
export function readCodevalancheNativeHarnessWarningKey(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

/**
 * F2: "Codex is ignoring 1 unrecognized configuration setting…" was said twice
 * after every answer. A turn says words it already said once (live, and when
 * read back from its journal); different words are said. A reviewer's verdicts
 * stay one per command they name. Returns the text to say, or null.
 */
export function createCodevalancheNativeWarningOnce(): (eventType: string, text: string | null) => string | null {
  const said = new Set<string>()
  return (eventType, text) => {
    if (!text || eventType === "guardianWarning") return text
    const key = readCodevalancheNativeHarnessWarningKey(text)
    if (said.has(key)) return null
    said.add(key)
    return text
  }
}

/**
 * F5: a context compaction the harness itself reported, as a `compaction`
 * narration item's text: its trigger (`auto`, `manual`, or `unknown`) and,
 * when reported, the tokens the context held before it ("auto 154000").
 * Claude Code's `system/compact_boundary` names both (`compact_metadata`);
 * Codex's `contextCompaction` item names neither. #141 (12 Oct 2026): and the
 * tokens it left, when known (Claude Code's `post_tokens`; Codex's token-usage
 * reading during it), so the marker reads "367k → 10k": "auto 367236 10091",
 * with `-` for an unknown before ("unknown - 31000").
 */
export type CodevalancheNativeCompactionNote = {
  trigger: "auto" | "manual" | null
  tokensBefore: number | null
  tokensAfter?: number | null
}

export function formatCodevalancheNativeCompactionNote(note: CodevalancheNativeCompactionNote): string {
  const after = note.tokensAfter ?? null
  return [note.trigger ?? "unknown", note.tokensBefore ?? (after === null ? "" : "-"), after ?? ""].join(" ").trim()
}

export function parseCodevalancheNativeCompactionNote(text: string): Required<CodevalancheNativeCompactionNote> {
  const [trigger, before, after] = text.trim().split(/\s+/u)
  const count = (value: string | undefined) => { const tokens = Number(value); return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null }
  return {
    trigger: trigger === "auto" || trigger === "manual" ? trigger : null,
    tokensBefore: count(before),
    tokensAfter: count(after),
  }
}

/** Claude Code's own compaction frame, as a note; null for any other frame. */
export function readClaudeCompactBoundaryNote(frame: Record<string, unknown>): string | null {
  if (frame.type !== "system" || frame.subtype !== "compact_boundary") return null
  const metadata = frame.compact_metadata && typeof frame.compact_metadata === "object"
    ? frame.compact_metadata as Record<string, unknown> : {}
  return formatCodevalancheNativeCompactionNote(parseCodevalancheNativeCompactionNote(`${String(metadata.trigger)} ${String(metadata.pre_tokens)} ${String(metadata.post_tokens)}`))
}

/** Every bound in one place, so the route and the conversation agree on them. */
export const CODEVALANCHE_AGENT_RUN_STEP_LIMITS = Object.freeze({
  /** Rows kept; the oldest finished rows leave first and are counted. */
  steps: STEP_MAX_ROWS,
  /** Lines of output a row keeps (the last ones; the first ones for a diff or a file read). */
  outputLines: STEP_OUTPUT_LINES,
  /** Characters of one output line. */
  lineChars: STEP_LINE_CHARS,
  /** Characters of a row's label. */
  labelChars: STEP_LABEL_CHARS,
  /** Output characters one snapshot carries; the oldest rows lose theirs first. */
  snapshotOutputChars: STEP_SNAPSHOT_OUTPUT_CHARS,
  /** Lane D3: narration items kept (messages and steered messages); the oldest leave first. */
  narrationItems: STEP_NARRATION_ITEMS,
  /** Lane D3: characters of one narration item. */
  narrationChars: STEP_NARRATION_CHARS,
  /** Lane D3: narration characters one snapshot carries; the oldest items leave first. */
  snapshotNarrationChars: STEP_SNAPSHOT_NARRATION_CHARS,
  /** Lane D3: characters of a subagent's task and of what it returned. */
  subagentTextChars: STEP_SUBAGENT_TEXT_CHARS,
  /** Characters of an automatic reviewer's reason for not approving a step. */
  reviewRationaleChars: STEP_REVIEW_RATIONALE_CHARS,
})

export type CodevalancheAgentRunStepKind =
  | "command"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "browser"
  | "computer_use"
  | "question"
  | "approval"
  | "tool"
  /** Lane D3: one delegated agent (a Codex subagent), with its waits folded in. */
  | "subagent"

/** `stopped`: still open when the run ended, so neither done nor failed is known. */
export type CodevalancheAgentRunStepStatus = "running" | "done" | "failed" | "stopped"

export type CodevalancheAgentRunStepFileAction = "create" | "edit" | "delete" | "write"

export type CodevalancheAgentRunStepOutput = NonNullable<NativeStep["output"]> & {
  omitted: "before" | "after"
}

export type CodevalancheAgentRunStep = Omit<NativeStep, "kind" | "fileAction" | "status" | "output" | "background" | "review"> & {
  kind: CodevalancheAgentRunStepKind
  fileAction: CodevalancheAgentRunStepFileAction | null
  status: CodevalancheAgentRunStepStatus
  output: CodevalancheAgentRunStepOutput | null
  background?: "running" | "ended"
  review?: CodevalancheAgentRunStepReview
}

/**
 * What the harness's automatic approval reviewer said about a step it did not
 * approve, as the harness reported it. Shown, never decided, by Codevalanche.
 */
export type CodevalancheAgentRunStepReview = NonNullable<NativeStep["review"]> & { reviewer: "codex_auto_review" }
export type CodevalancheAgentRunStepQuestion = NonNullable<NativeStep["questions"]>[number]
export type CodevalancheAgentRunStepSubagent = NonNullable<NativeStep["subagent"]>

/**
 * Lane D3: something the turn said between its steps. `message`: the agent's
 * own words; `steer`: a message the person sent into the running turn (its text
 * is empty when the harness did not echo it back); `warning`: a warning the
 * harness itself reported (Codex's `guardianWarning`), in its own words;
 * `compaction` (F5): a context compaction the harness reported, its text a
 * `formatCodevalancheNativeCompactionNote` note.
 */
export type CodevalancheAgentRunNarration = Omit<RunSteps["narration"][number], "kind" | "runLimit" | "notice"> & {
  kind: "message" | "steer" | "warning" | "compaction"
  runLimit?: CodevalancheAgentRunLimitNote
  notice?: CodevalancheAgentRunNotice
}

/** The notices a run may carry as a code (`steps::run_notice::RUN_NOTICES` in Rust). */
const CODEVALANCHE_AGENT_RUN_NOTICES = ["connectors_unavailable"] as const
export type CodevalancheAgentRunNotice = typeof CODEVALANCHE_AGENT_RUN_NOTICES[number]
export function readCodevalancheAgentRunNotice(value: unknown): CodevalancheAgentRunNotice | null {
  return (CODEVALANCHE_AGENT_RUN_NOTICES as readonly unknown[]).includes(value) ? value as CodevalancheAgentRunNotice : null
}

export type CodevalancheAgentRunStepsSnapshot = Omit<RunSteps, "steps" | "format" | "narration"> & {
  format: typeof CODEVALANCHE_AGENT_RUN_STEPS_FORMAT
  steps: CodevalancheAgentRunStep[]
  narration: CodevalancheAgentRunNarration[]
}

/**
 * 13 Oct 2026 (lane A, "like the Codex app"): ONE MESSAGE OF THE ANSWER, AS A
 * PLACE IN THE TURN. A finished turn's answer entry holds every message the
 * agent wrote (F1/B4), so its steps can only sit between those words if the
 * reader knows where each message starts and ends in the answer. A mark
 * carries the message's first and last words (redacted like any narration,
 * `CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS` each) and where it happened: the
 * first step after it, and the last narration item shown before it. Never the
 * whole message: the answer entry already has it.
 */
export type CodevalancheAgentRunAnswerMark = NonNullable<RunSteps["answerMarks"]>[number]

export const CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS = RUN_ANSWER_MARK_CHARS

/** The marks of the messages `isAnswer` names, in the order the turn wrote them. */
export function buildCodevalancheAgentRunAnswerMarks<T extends Pick<CodevalancheAgentRunNarration, "id" | "kind" | "text" | "beforeStepId">>(input: {
  narration: readonly T[]
  isAnswer: (item: T) => boolean
  /** The redaction every narration item passes, applied to the whole message before it is cut. */
  present: (text: string) => string
}): CodevalancheAgentRunAnswerMark[] {
  const marks: CodevalancheAgentRunAnswerMark[] = []
  let afterNarrationId: string | null = null
  for (const item of input.narration) {
    if (!input.isAnswer(item)) {
      if (item.kind === "steer" || item.text) afterNarrationId = item.id
      continue
    }
    if (item.kind !== "message") continue
    // By code point, so a cut never splits a character in two.
    const characters = Array.from(input.present(item.text))
    if (characters.length === 0) continue
    marks.push({
      head: characters.slice(0, CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS).join(""),
      tail: characters.slice(-CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS).join(""),
      beforeStepId: item.beforeStepId,
      afterNarrationId,
    })
  }
  return marks
}

export type CodevalancheAgentRunStepFold = {
  /** Folds one event. True when a row changed. Events at or below the last seq are ignored. */
  accept(event: CodevalancheAgentEvent | import("./codevalancheChatEvent.ts").CodevalancheChatEvent): boolean
  /** The rows now, memoized: the same object until an event changes something. */
  snapshot(): CodevalancheAgentRunStepsSnapshot
  /**
   * P09 P7: the engine's state of the run now. The turn closes, stops at an
   * interruption and reopens from it alone, never from lifecycle events.
   * True when the fold changed.
   */
  acceptRunState(state: Pick<import("./codevalancheAgentPlatformKernel.ts").CodevalancheAgentRunState, "status" | "finishedAt">): boolean
  readonly runId: string | null
  readonly stepCount: number
  readonly settled: boolean
  /** Bumped on every change. */
  readonly version: number
}
